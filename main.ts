import {
	App,
	debounce,
	Debouncer,
	Editor,
	editorInfoField,
	MarkdownFileInfo,
	MarkdownView,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	TFile,
} from "obsidian";
import { EditorView, ViewUpdate } from "@codemirror/view";
import { GoogleAuthManager, OAuthTokenState, REDIRECT_URI } from "./auth";
import {
	appendSyncFootprint,
	DEFAULT_CATEGORY,
	extractSyncId,
	formatSyncFootprint,
	hasSyncFootprint,
	ParsedTask,
	parseSyncedTaskLine,
	parseTaskLine,
	rewriteSyncedTaskLine,
} from "./parser";
import { GoogleTask, GoogleTasksApiClient, GoogleTasksNotFoundError } from "./tasksApi";

export interface SyncedTaskSnapshot {
	title: string;
	category: string;
	due?: string;
	completed: boolean;
	/** Vault path of the note holding the task line (hint for pulling; may be stale after moves) */
	path?: string;
}

export interface GTasksPluginSettings extends OAuthTokenState {
	defaultCategory: string;
	autoSync: boolean;
	autoSyncDebounceMs: number;
	/** How often to pull changes from Google Tasks into notes (0 disables) */
	pullIntervalMinutes: number;
	/** `updatedMin` cursor for the next pull (RFC 3339); empty means "pull everything" */
	lastPullUpdatedMin: string;
	/** Last Markdown state reconciled with Google Tasks, keyed by Google Task ID */
	syncedTasks: Record<string, SyncedTaskSnapshot>;
}

export const DEFAULT_SETTINGS: GTasksPluginSettings = {
	clientId: "",
	clientSecret: "",
	accessToken: "",
	refreshToken: "",
	tokenExpiry: 0,
	defaultCategory: DEFAULT_CATEGORY,
	autoSync: true,
	autoSyncDebounceMs: 2000,
	pullIntervalMinutes: 5,
	lastPullUpdatedMin: "",
	syncedTasks: {},
};

/** How a synced line differs from its last reconciled snapshot */
type SyncedTaskChange = "none" | "completion-only" | "content";

/** Outcome of pushing an edited synced task; `null` means a transient failure (retry on next scan) */
type PushResult = { newTaskId: string; pushed: boolean } | null;

type EditorSyncOptions = { notifyUser: boolean; skipActiveCursorLine: boolean };

/** A Google-side change to a synced task, waiting to be written into its note */
type RemoteChange = { taskId: string; remote: SyncedTaskSnapshot; updated: number };

/** Re-fetch this far back on each pull, to tolerate clock skew between this machine and Google */
const PULL_OVERLAP_MS = 2 * 60 * 1000;

export default class ObsidianGTasksPlugin extends Plugin {
	public settings: GTasksPluginSettings = { ...DEFAULT_SETTINGS };
	public authManager!: GoogleAuthManager;
	public tasksApi!: GoogleTasksApiClient;

	/** Per-file promise chains so two syncs of the same file never run concurrently (prevents duplicate creates) */
	private fileSyncQueues = new Map<string, Promise<unknown>>();
	/** Flag to suppress re-triggering editor-change when the plugin writes %%gtask:<ID>%% */
	private isApplyingSyncFootprint = false;
	/** Per-file debouncers, so editing file B doesn't swallow a pending sync of file A */
	private editorDebouncers = new Map<string, Debouncer<[Editor, TFile | null], void>>();
	/** Per-file debounce timers for vault modifications */
	private vaultModifyTimers = new Map<string, ReturnType<typeof setTimeout>>();
	/** Guards against overlapping pulls */
	private isPulling = false;
	/** Whether synced lines without a snapshot (created by older builds) were reconciled this session */
	private legacyReconcileDone = false;
	private pullIntervalId: number | null = null;

	public async onload(): Promise<void> {
		await this.loadSettings();

		this.authManager = new GoogleAuthManager(
			() => this.settings,
			async (updatedTokens) => {
				Object.assign(this.settings, updatedTokens);
				await this.saveSettings();
			}
		);

		this.tasksApi = new GoogleTasksApiClient(this.authManager);

		// Command Palette: "Sync tasks in current file"
		this.addCommand({
			id: "sync-tasks-in-current-file",
			name: "Sync tasks in current file",
			editorCallback: async (editor: Editor, ctx: MarkdownView | MarkdownFileInfo) => {
				await this.syncEditorTasks(editor, ctx.file ?? null, {
					notifyUser: true,
					skipActiveCursorLine: false,
				});
			},
		});

		this.addCommand({
			id: "pull-from-google-tasks",
			name: "Pull changes from Google Tasks",
			callback: async () => {
				await this.pullFromGoogle(true);
			},
		});

		// Debounced sync on edits (lines under the cursor are deferred until the cursor leaves them)
		this.registerEvent(
			this.app.workspace.on(
				"editor-change",
				(editor: Editor, info: MarkdownView | MarkdownFileInfo) => {
					if (this.isApplyingSyncFootprint || !this.canAutoSync()) {
						return;
					}
					this.scheduleEditorSync(editor, info.file ?? null);
				}
			)
		);

		// Cursor moved to a different line: lines skipped earlier because the cursor was on them
		// are now eligible, but no edit happens, so editor-change would never fire for them.
		this.registerEditorExtension(
			EditorView.updateListener.of((update) => this.onEditorViewUpdate(update))
		);

		// Any file modification (reading-mode checkbox clicks, other plugins, external sync, closed files)
		this.registerEvent(
			this.app.vault.on("modify", (abstractFile) => {
				if (this.isApplyingSyncFootprint || !this.canAutoSync()) {
					return;
				}
				if (!(abstractFile instanceof TFile) || abstractFile.extension !== "md") {
					return;
				}
				this.scheduleBackgroundFileSync(abstractFile);
			})
		);

		// Keep snapshot path hints valid when notes are renamed or moved
		this.registerEvent(
			this.app.vault.on("rename", (abstractFile, oldPath) => {
				let changed = false;
				for (const snapshot of Object.values(this.settings.syncedTasks)) {
					if (snapshot.path === oldPath) {
						snapshot.path = abstractFile.path;
						changed = true;
					}
				}
				if (changed) {
					void this.saveSettings();
				}
			})
		);

		this.addSettingTab(new GTasksSettingTab(this.app, this));

		this.configurePullInterval();
		this.app.workspace.onLayoutReady(() => {
			void this.pullFromGoogle(false);
		});
	}

	public onunload(): void {
		this.authManager?.stopActiveServer();
		for (const debouncer of this.editorDebouncers.values()) {
			debouncer.cancel();
		}
		this.editorDebouncers.clear();
		for (const timer of this.vaultModifyTimers.values()) {
			clearTimeout(timer);
		}
		this.vaultModifyTimers.clear();
	}

	/** Drops existing debouncers so new ones pick up a changed debounce delay. */
	public configureDebouncedSync(): void {
		for (const debouncer of this.editorDebouncers.values()) {
			debouncer.cancel();
		}
		this.editorDebouncers.clear();
	}

	/** (Re)starts the periodic pull timer from the current settings. */
	public configurePullInterval(): void {
		if (this.pullIntervalId !== null) {
			window.clearInterval(this.pullIntervalId);
			this.pullIntervalId = null;
		}
		const minutes = this.settings.pullIntervalMinutes;
		if (minutes > 0) {
			this.pullIntervalId = this.registerInterval(
				window.setInterval(() => void this.pullFromGoogle(false), minutes * 60 * 1000)
			);
		}
	}

	public async loadSettings(): Promise<void> {
		const loaded = await this.loadData();
		this.settings = Object.assign({}, DEFAULT_SETTINGS, loaded);
		if (!this.settings.syncedTasks) {
			this.settings.syncedTasks = {};
		}
	}

	public async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	private canAutoSync(): boolean {
		return this.settings.autoSync && this.authManager.isAuthenticated();
	}

	private getDefaultCategory(): string {
		return this.settings.defaultCategory.trim() || DEFAULT_CATEGORY;
	}

	private scheduleEditorSync(editor: Editor, file: TFile | null): void {
		const key = file?.path ?? "active-editor";
		let debouncer = this.editorDebouncers.get(key);
		if (!debouncer) {
			debouncer = debounce(
				(ed: Editor, f: TFile | null) => {
					void this.syncEditorTasks(ed, f, {
						notifyUser: false,
						skipActiveCursorLine: true,
					});
				},
				this.settings.autoSyncDebounceMs,
				true
			);
			this.editorDebouncers.set(key, debouncer);
		}
		debouncer(editor, file);
	}

	private onEditorViewUpdate(update: ViewUpdate): void {
		if (!update.selectionSet || update.docChanged || !this.canAutoSync()) {
			return;
		}
		const prevLine = update.startState.doc.lineAt(update.startState.selection.main.head).number;
		const nextLine = update.state.doc.lineAt(update.state.selection.main.head).number;
		if (prevLine === nextLine) {
			return;
		}
		const info = update.state.field(editorInfoField, false);
		if (!info?.editor) {
			return;
		}
		this.scheduleEditorSync(info.editor, info.file ?? null);
	}

	/** Runs `job` after any sync already queued for `key` has finished. */
	private runSerialized<T>(key: string, job: () => Promise<T>): Promise<T> {
		const previous = this.fileSyncQueues.get(key) ?? Promise.resolve();
		const run = previous.catch(() => undefined).then(job);
		const tail = run.catch(() => undefined);
		this.fileSyncQueues.set(key, tail);
		void tail.then(() => {
			if (this.fileSyncQueues.get(key) === tail) {
				this.fileSyncQueues.delete(key);
			}
		});
		return run;
	}

	/**
	 * Scans an Editor instance for:
	 * 1. Unsynced `#task` lines (creating them in Google Tasks and appending `%%gtask:<TASK_ID>%%`).
	 * 2. Already-synced `%%gtask:<TASK_ID>%%` lines whose title, category, due date, or completion
	 *    status changed (updating them in Google Tasks).
	 *
	 * When `skipActiveCursorLine` is true (automatic sync), the line under the cursor is deferred so
	 * tasks aren't synced mid-typing. A pure checkbox toggle is still pushed immediately.
	 */
	public syncEditorTasks(
		editor: Editor,
		file: TFile | null,
		options: EditorSyncOptions
	): Promise<number> {
		return this.runSerialized(file?.path ?? "active-editor", () =>
			this.syncEditorTasksNow(editor, file, options)
		);
	}

	private async syncEditorTasksNow(
		editor: Editor,
		file: TFile | null,
		options: EditorSyncOptions
	): Promise<number> {
		if (!this.authManager.isAuthenticated()) {
			if (options.notifyUser) {
				new Notice("Please authenticate with Google Tasks in plugin settings first.");
			}
			return 0;
		}

		const lineCount = editor.lineCount();
		const activeCursorLine = editor.getCursor().line;
		const defaultCategory = this.getDefaultCategory();
		const toCreate: ParsedTask[] = [];
		const toUpdate: ParsedTask[] = [];
		const toNormalize: ParsedTask[] = [];

		for (let i = 0; i < lineCount; i++) {
			const onCursor = options.skipActiveCursorLine && i === activeCursorLine;
			const line = editor.getLine(i);

			const unsynced = parseTaskLine(line, i, defaultCategory);
			if (unsynced) {
				if (!onCursor) {
					toCreate.push(unsynced);
				}
				continue;
			}

			const synced = parseSyncedTaskLine(line, i, defaultCategory);
			if (!synced?.existingTaskId) {
				continue;
			}

			const change = this.classifySyncedTaskChange(synced);
			if (change === "none") {
				if (synced.needsFootprintNormalization && !onCursor) {
					toNormalize.push(synced);
				}
				continue;
			}
			if (onCursor && change !== "completion-only") {
				continue;
			}
			toUpdate.push(synced);
		}

		if (toCreate.length === 0 && toUpdate.length === 0 && toNormalize.length === 0) {
			if (options.notifyUser) {
				new Notice("All #task items in the current file are already up to date.");
			}
			return 0;
		}

		let syncedCount = 0;
		let settingsDirty = false;

		// 1. Create new unsynced tasks
		for (const task of toCreate) {
			// The line may have been edited or already synced since the scan
			if (this.locateTaskLineInEditor(editor, task) === null) {
				continue;
			}
			try {
				const createdTask = await this.tasksApi.syncParsedTask(task);
				if (this.appendFootprintInEditor(editor, task, createdTask.id)) {
					this.settings.syncedTasks[createdTask.id] = this.snapshotOf(task, file?.path);
					settingsDirty = true;
					syncedCount++;
				}
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				console.error("[obsidian-gtasks] Failed to sync task:", task.title, err);
				new Notice(`Google Tasks sync error: ${message}`);
			}
		}

		// 2. Push edits of already-synced tasks (checked off, title/date/category changed)
		for (const task of toUpdate) {
			const result = await this.pushSyncedTaskUpdate(task, file?.path);
			if (!result) {
				continue;
			}
			settingsDirty = true;
			if (result.pushed) {
				syncedCount++;
			}
			const idChanged = result.newTaskId !== task.existingTaskId;
			if (idChanged || task.needsFootprintNormalization) {
				this.rewriteFootprintInEditor(editor, task, result.newTaskId, !idChanged);
			}
		}

		// 3. Footprint moved back to end-of-line (text typed after it, nothing else changed)
		for (const task of toNormalize) {
			this.rewriteFootprintInEditor(editor, task, task.existingTaskId!, true);
		}

		if (settingsDirty) {
			await this.saveSettings();
		}

		if (options.notifyUser) {
			new Notice(
				syncedCount > 0
					? `Synced ${syncedCount} task${syncedCount === 1 ? "" : "s"} to Google Tasks.`
					: "All #task items in the current file are already up to date."
			);
		}

		return syncedCount;
	}

	private snapshotOf(task: ParsedTask, path?: string): SyncedTaskSnapshot {
		return {
			title: task.title,
			category: task.category,
			due: task.due,
			completed: Boolean(task.completed),
			...(path ? { path } : {}),
		};
	}

	private classifySyncedTaskChange(parsed: ParsedTask): SyncedTaskChange {
		const prev = this.settings.syncedTasks[parsed.existingTaskId!];
		if (!prev) {
			// Created by an older build that didn't record snapshots
			return "content";
		}
		const contentChanged =
			prev.title !== parsed.title ||
			prev.category !== parsed.category ||
			(prev.due ?? undefined) !== (parsed.due ?? undefined);
		if (contentChanged) {
			return "content";
		}
		return Boolean(prev.completed) !== Boolean(parsed.completed) ? "completion-only" : "none";
	}

	/**
	 * Pushes a synced line's current state to Google Tasks and records the new snapshot
	 * (in memory; the caller saves settings).
	 */
	private async pushSyncedTaskUpdate(
		task: ParsedTask,
		path?: string,
		options: { quiet?: boolean } = {}
	): Promise<PushResult> {
		const taskId = task.existingTaskId!;
		const prev = this.settings.syncedTasks[taskId];
		const local = this.snapshotOf(task, path ?? prev?.path);

		try {
			let desired = task;
			if (!prev) {
				// No snapshot: we can't tell which side changed. Don't reopen a task that was
				// completed in Google but is still unchecked here; push everything else.
				const remote = await this.tasksApi.getTaskInCategory(task.category, taskId);
				const remoteCompleted = remote.status === "completed";
				const mergedCompleted = Boolean(task.completed) || remoteCompleted;
				if (
					remote.title === task.title &&
					(remote.due ?? undefined) === (task.due ?? undefined) &&
					remoteCompleted === mergedCompleted
				) {
					this.settings.syncedTasks[taskId] = local;
					return { newTaskId: taskId, pushed: false };
				}
				desired = { ...task, completed: mergedCompleted };
			}

			const updated = await this.tasksApi.updateParsedTask(
				taskId,
				desired,
				prev?.category ?? task.category
			);
			const newTaskId = updated.id || taskId;
			if (newTaskId !== taskId) {
				delete this.settings.syncedTasks[taskId];
			}
			this.settings.syncedTasks[newTaskId] = local;
			return { newTaskId, pushed: true };
		} catch (err) {
			if (err instanceof GoogleTasksNotFoundError) {
				// Deleted (or moved by hand) in Google Tasks. Record the state so we stop retrying every scan.
				console.warn("[obsidian-gtasks] Task not found in Google Tasks:", task.title, err);
				if (!options.quiet) {
					new Notice(
						`Google Tasks: "${task.title}" was not found in list "${prev?.category ?? task.category}". Its edits won't sync.`
					);
				}
				this.settings.syncedTasks[taskId] = local;
				return { newTaskId: taskId, pushed: false };
			}
			const message = err instanceof Error ? err.message : String(err);
			console.error("[obsidian-gtasks] Failed to update task:", task.title, err);
			if (!options.quiet) {
				new Notice(`Google Tasks update error: ${message}`);
			}
			return null;
		}
	}

	/**
	 * Appends ` %%gtask:<TASK_ID>%%` to the end of the target task line in the editor
	 * using targeted `editor.replaceRange` so cursor position and scroll state are preserved.
	 */
	private appendFootprintInEditor(
		editor: Editor,
		task: ParsedTask,
		googleTaskId: string
	): boolean {
		const targetLineIndex = this.locateTaskLineInEditor(editor, task);
		if (targetLineIndex === null) {
			return false;
		}

		const currentLine = editor.getLine(targetLineIndex);
		const trimmedLength = currentLine.replace(/\s+$/, "").length;
		const suffix = ` ${formatSyncFootprint(googleTaskId)}`;

		const cursorBefore = editor.getCursor();
		const hasSelection = editor.somethingSelected();

		this.isApplyingSyncFootprint = true;
		try {
			editor.replaceRange(
				suffix,
				{ line: targetLineIndex, ch: trimmedLength },
				{ line: targetLineIndex, ch: currentLine.length }
			);

			if (
				!hasSelection &&
				cursorBefore.line === targetLineIndex &&
				cursorBefore.ch >= trimmedLength
			) {
				editor.setCursor({ line: targetLineIndex, ch: cursorBefore.ch });
			}
		} finally {
			this.isApplyingSyncFootprint = false;
		}

		return true;
	}

	/**
	 * Rewrites the line's footprint as `%%gtask:<newTaskId>%%` at the very end of the line
	 * (moves it back if text was typed after it, and/or swaps the ID after a cross-list move).
	 * With `respectCursor`, a line the cursor is on is left alone (it gets normalized later).
	 */
	private rewriteFootprintInEditor(
		editor: Editor,
		task: ParsedTask,
		newTaskId: string,
		respectCursor: boolean
	): void {
		const marker = formatSyncFootprint(task.existingTaskId!);
		const lineCount = editor.lineCount();
		let targetLineIndex: number | null = null;

		if (
			task.lineNumber >= 0 &&
			task.lineNumber < lineCount &&
			editor.getLine(task.lineNumber).includes(marker)
		) {
			targetLineIndex = task.lineNumber;
		} else {
			for (let i = 0; i < lineCount; i++) {
				if (editor.getLine(i).includes(marker)) {
					targetLineIndex = i;
					break;
				}
			}
		}

		if (targetLineIndex === null) {
			return;
		}
		if (respectCursor && editor.getCursor().line === targetLineIndex) {
			return;
		}

		const currentLine = editor.getLine(targetLineIndex);
		const normalizedLine = appendSyncFootprint(currentLine, newTaskId);
		if (normalizedLine === currentLine) {
			return;
		}

		this.isApplyingSyncFootprint = true;
		try {
			editor.replaceRange(
				normalizedLine,
				{ line: targetLineIndex, ch: 0 },
				{ line: targetLineIndex, ch: currentLine.length }
			);
		} finally {
			this.isApplyingSyncFootprint = false;
		}
	}

	/**
	 * Finds the current line number of an unsynced `ParsedTask` in the editor, accounting for
	 * line insertions/deletions while a network request was in flight.
	 */
	private locateTaskLineInEditor(editor: Editor, task: ParsedTask): number | null {
		const lineCount = editor.lineCount();
		const defaultCategory = this.getDefaultCategory();

		// 1. Check original line index first (fast path)
		if (task.lineNumber >= 0 && task.lineNumber < lineCount) {
			const candidate = editor.getLine(task.lineNumber);
			if (!hasSyncFootprint(candidate)) {
				if (candidate === task.originalLine) {
					return task.lineNumber;
				}
				const reparsed = parseTaskLine(candidate, task.lineNumber, defaultCategory);
				if (
					reparsed &&
					reparsed.title === task.title &&
					reparsed.category === task.category &&
					reparsed.due === task.due
				) {
					return task.lineNumber;
				}
			}
		}

		// 2. Fallback: scan all lines in case lines were added/removed above during the API call
		for (let i = 0; i < lineCount; i++) {
			const candidate = editor.getLine(i);
			if (candidate === task.originalLine && !hasSyncFootprint(candidate)) {
				return i;
			}
		}

		return null;
	}

	/**
	 * Pulls changes made in Google Tasks (completion, title, due date, list) into the notes.
	 *
	 * Per field, a Google-side change is applied only if the note hasn't also changed that field
	 * since the last sync; otherwise the note wins and is pushed back. The snapshot is set to the
	 * Google state, so any remaining local differences are picked up by the normal push.
	 */
	public async pullFromGoogle(notifyUser: boolean): Promise<number> {
		if (this.isPulling) {
			return 0;
		}
		if (!this.authManager.isAuthenticated()) {
			if (notifyUser) {
				new Notice("Please authenticate with Google Tasks in plugin settings first.");
			}
			return 0;
		}

		this.isPulling = true;
		try {
			if (!this.legacyReconcileDone && this.canAutoSync()) {
				await this.reconcileLegacySyncedTasks();
				this.legacyReconcileDone = true;
			}

			const startedAt = Date.now();
			const updatedMin = this.settings.lastPullUpdatedMin || undefined;
			const changes = await this.fetchRemoteChanges(updatedMin);

			let applied = 0;
			const deferredUpdates: number[] = [];

			if (changes.length > 0) {
				const locations = await this.locateSyncedTaskFiles(changes.map((c) => c.taskId));
				const byFile = new Map<TFile, RemoteChange[]>();
				for (const change of changes) {
					const file = locations.get(change.taskId);
					if (!file) {
						continue; // the task line no longer exists in the vault
					}
					const list = byFile.get(file) ?? [];
					list.push(change);
					byFile.set(file, list);
				}

				for (const [file, fileChanges] of byFile) {
					const result = await this.runSerialized(file.path, () =>
						this.applyRemoteChangesToFile(file, fileChanges)
					);
					applied += result.applied;
					deferredUpdates.push(...result.deferred);
				}
			}

			// Changes we couldn't apply yet (line being edited) are re-fetched next time
			const nextCursor =
				deferredUpdates.length > 0
					? Math.min(...deferredUpdates) - 1000
					: startedAt - PULL_OVERLAP_MS;
			this.settings.lastPullUpdatedMin = new Date(nextCursor).toISOString();
			await this.saveSettings();

			if (notifyUser) {
				new Notice(
					applied > 0
						? `Pulled ${applied} change${applied === 1 ? "" : "s"} from Google Tasks.`
						: "Notes are already up to date with Google Tasks."
				);
			}
			return applied;
		} catch (err) {
			console.error("[obsidian-gtasks] Pull from Google Tasks failed:", err);
			if (notifyUser) {
				const message = err instanceof Error ? err.message : String(err);
				new Notice(`Google Tasks pull error: ${message}`);
			}
			return 0;
		} finally {
			this.isPulling = false;
		}
	}

	/**
	 * Gives a snapshot to every `%%gtask:<ID>%%` line that lacks one (created by builds that didn't
	 * record snapshots), so pulls can track them. Only touches already-synced lines.
	 */
	private async reconcileLegacySyncedTasks(): Promise<void> {
		const defaultCategory = this.getDefaultCategory();
		let dirty = false;

		for (const file of this.app.vault.getMarkdownFiles()) {
			const content = await this.app.vault.cachedRead(file);
			if (!content.includes("%%gtask:")) {
				continue;
			}
			await this.runSerialized(file.path, async () => {
				const view = this.findSourceEditorForFile(file);
				const lines = (view ? view.editor.getValue() : content).split(/\r?\n/);
				for (let i = 0; i < lines.length; i++) {
					const synced = parseSyncedTaskLine(lines[i], i, defaultCategory);
					if (!synced?.existingTaskId || this.settings.syncedTasks[synced.existingTaskId]) {
						continue;
					}
					if (await this.pushSyncedTaskUpdate(synced, file.path, { quiet: true })) {
						dirty = true;
					}
				}
			});
		}

		if (dirty) {
			await this.saveSettings();
		}
	}

	/** Synced tasks whose Google state differs from the last reconciled snapshot. */
	private async fetchRemoteChanges(updatedMin?: string): Promise<RemoteChange[]> {
		const changes: RemoteChange[] = [];
		const lists = await this.tasksApi.fetchAllTaskLists();

		for (const list of lists) {
			const tasks = await this.tasksApi.listTasks(list.id, updatedMin);
			for (const task of tasks) {
				const snapshot = this.settings.syncedTasks[task.id];
				if (!snapshot || task.deleted) {
					continue;
				}
				const remote = this.remoteSnapshotOf(task, list.title, snapshot);
				if (
					remote.title === snapshot.title &&
					remote.category === snapshot.category &&
					(remote.due ?? undefined) === (snapshot.due ?? undefined) &&
					remote.completed === Boolean(snapshot.completed)
				) {
					continue;
				}
				const updated = task.updated ? Date.parse(task.updated) : Date.now();
				changes.push({ taskId: task.id, remote, updated: isNaN(updated) ? Date.now() : updated });
			}
		}

		return changes;
	}

	private remoteSnapshotOf(
		task: GoogleTask,
		listTitle: string,
		snapshot: SyncedTaskSnapshot
	): SyncedTaskSnapshot {
		const title = task.title?.replace(/\s+/g, " ").trim();
		const trimmedList = listTitle.trim();
		// A list title that can't be written as a single #tag can't be mirrored into the note
		const category =
			trimmedList.toLowerCase() === snapshot.category.toLowerCase() || /[\s#]/.test(trimmedList)
				? snapshot.category
				: trimmedList;
		return {
			title: title || snapshot.title,
			category,
			due: task.due || undefined,
			completed: task.status === "completed",
			path: snapshot.path,
		};
	}

	/** Finds which note holds each task's `%%gtask:<ID>%%` line (path hint first, then a vault scan). */
	private async locateSyncedTaskFiles(taskIds: string[]): Promise<Map<string, TFile>> {
		const found = new Map<string, TFile>();
		const remaining = new Set<string>();

		for (const taskId of taskIds) {
			const hint = this.settings.syncedTasks[taskId]?.path;
			const file = hint ? this.app.vault.getAbstractFileByPath(hint) : null;
			if (file instanceof TFile && (await this.fileContains(file, formatSyncFootprint(taskId)))) {
				found.set(taskId, file);
			} else {
				remaining.add(taskId);
			}
		}

		if (remaining.size > 0) {
			for (const file of this.app.vault.getMarkdownFiles()) {
				const content = await this.app.vault.cachedRead(file);
				for (const taskId of [...remaining]) {
					if (content.includes(formatSyncFootprint(taskId))) {
						found.set(taskId, file);
						remaining.delete(taskId);
						this.settings.syncedTasks[taskId].path = file.path;
					}
				}
				if (remaining.size === 0) {
					break;
				}
			}
		}

		return found;
	}

	private async fileContains(file: TFile, text: string): Promise<boolean> {
		const view = this.findSourceEditorForFile(file);
		const content = view ? view.editor.getValue() : await this.app.vault.cachedRead(file);
		return content.includes(text);
	}

	/**
	 * Merges Google-side changes into a synced line. Updates the snapshot to the Google state
	 * and returns the new line, or `null` if the line isn't the expected synced task.
	 */
	private mergeRemoteIntoLine(line: string, change: RemoteChange, path: string): string | null {
		const parsed = parseSyncedTaskLine(line, 0, this.getDefaultCategory());
		const snapshot = this.settings.syncedTasks[change.taskId];
		if (!parsed || parsed.existingTaskId !== change.taskId || !snapshot) {
			return null;
		}

		const remote = change.remote;
		const pick = <T>(local: T, remoteValue: T, snapValue: T): T =>
			remoteValue !== snapValue && local === snapValue ? remoteValue : local;

		const merged = {
			title: pick(parsed.title, remote.title, snapshot.title),
			category: pick(parsed.category, remote.category, snapshot.category),
			due: pick(parsed.due ?? undefined, remote.due ?? undefined, snapshot.due ?? undefined),
			completed: pick(Boolean(parsed.completed), remote.completed, Boolean(snapshot.completed)),
		};

		this.settings.syncedTasks[change.taskId] = { ...remote, path };
		return rewriteSyncedTaskLine(line, merged, this.getDefaultCategory()) ?? line;
	}

	/** Must run inside `runSerialized(file.path, ...)`. */
	private async applyRemoteChangesToFile(
		file: TFile,
		changes: RemoteChange[]
	): Promise<{ applied: number; deferred: number[] }> {
		let applied = 0;
		const deferred: number[] = [];
		const byMarker = new Map(changes.map((c) => [formatSyncFootprint(c.taskId), c]));
		const changeForLine = (line: string): RemoteChange | undefined => {
			const taskId = extractSyncId(line);
			return taskId ? byMarker.get(formatSyncFootprint(taskId)) : undefined;
		};

		const view = this.findSourceEditorForFile(file);
		if (view) {
			const editor = view.editor;
			const isActive = this.app.workspace.activeEditor?.editor === editor;
			const cursorLine = editor.getCursor().line;

			for (let i = 0; i < editor.lineCount(); i++) {
				const line = editor.getLine(i);
				const change = changeForLine(line);
				if (!change) {
					continue;
				}
				if (isActive && i === cursorLine) {
					deferred.push(change.updated); // don't rewrite the line being typed on
					continue;
				}
				const newLine = this.mergeRemoteIntoLine(line, change, file.path);
				if (newLine === null || newLine === line) {
					continue;
				}
				this.isApplyingSyncFootprint = true;
				try {
					editor.replaceRange(newLine, { line: i, ch: 0 }, { line: i, ch: line.length });
				} finally {
					this.isApplyingSyncFootprint = false;
				}
				applied++;
			}

			// Push back any fields where the note's own edits won
			if (this.canAutoSync()) {
				await this.syncEditorTasksNow(editor, file, {
					notifyUser: false,
					skipActiveCursorLine: isActive,
				});
			}
			return { applied, deferred };
		}

		this.isApplyingSyncFootprint = true;
		try {
			await this.app.vault.process(file, (data) =>
				data
					.split(/\r?\n/)
					.map((line) => {
						const change = changeForLine(line);
						if (!change) {
							return line;
						}
						const newLine = this.mergeRemoteIntoLine(line, change, file.path);
						if (newLine === null || newLine === line) {
							return line;
						}
						applied++;
						return newLine;
					})
					.join("\n")
			);
		} finally {
			this.isApplyingSyncFootprint = false;
		}

		if (this.canAutoSync()) {
			await this.syncBackgroundFile(file);
		}
		return { applied, deferred };
	}

	/** Editor of a view showing `file` in editing (source / live preview) mode, if any. */
	private findSourceEditorForFile(file: TFile): MarkdownView | null {
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			const view = leaf.view;
			if (
				view instanceof MarkdownView &&
				view.file?.path === file.path &&
				view.getMode() === "source"
			) {
				return view;
			}
		}
		return null;
	}

	private scheduleBackgroundFileSync(file: TFile): void {
		const existingTimer = this.vaultModifyTimers.get(file.path);
		if (existingTimer) {
			clearTimeout(existingTimer);
		}

		const timer = setTimeout(() => {
			this.vaultModifyTimers.delete(file.path);
			void this.runSerialized(file.path, () => this.syncBackgroundFile(file));
		}, this.settings.autoSyncDebounceMs);

		this.vaultModifyTimers.set(file.path, timer);
	}

	/** Must run inside `runSerialized(file.path, ...)`. */
	private async syncBackgroundFile(file: TFile): Promise<void> {
		if (!this.canAutoSync()) {
			return;
		}

		// Open in an editing view: go through the editor so cursor/scroll state is preserved
		const view = this.findSourceEditorForFile(file);
		if (view) {
			const isActive = this.app.workspace.activeEditor?.editor === view.editor;
			await this.syncEditorTasksNow(view.editor, file, {
				notifyUser: false,
				skipActiveCursorLine: isActive,
			});
			return;
		}

		const content = await this.app.vault.read(file);
		const lines = content.split(/\r?\n/);
		const defaultCategory = this.getDefaultCategory();
		const createdIds = new Map<string, string>();
		const footprintRewrites = new Map<string, string>();
		let settingsDirty = false;

		for (let i = 0; i < lines.length; i++) {
			const unsynced = parseTaskLine(lines[i], i, defaultCategory);
			if (unsynced) {
				if (createdIds.has(unsynced.originalLine)) {
					continue;
				}
				try {
					const created = await this.tasksApi.syncParsedTask(unsynced);
					createdIds.set(unsynced.originalLine, created.id);
					this.settings.syncedTasks[created.id] = this.snapshotOf(unsynced, file.path);
					settingsDirty = true;
				} catch (err) {
					console.error("[obsidian-gtasks] Background file sync error:", err);
				}
				continue;
			}

			const synced = parseSyncedTaskLine(lines[i], i, defaultCategory);
			if (!synced?.existingTaskId) {
				continue;
			}
			const oldId = synced.existingTaskId;

			if (this.classifySyncedTaskChange(synced) === "none") {
				if (synced.needsFootprintNormalization) {
					footprintRewrites.set(oldId, oldId);
				}
				continue;
			}

			const result = await this.pushSyncedTaskUpdate(synced, file.path);
			if (!result) {
				continue;
			}
			settingsDirty = true;
			if (result.newTaskId !== oldId || synced.needsFootprintNormalization) {
				footprintRewrites.set(oldId, result.newTaskId);
			}
		}

		if (settingsDirty) {
			await this.saveSettings();
		}

		if (createdIds.size === 0 && footprintRewrites.size === 0) {
			return;
		}

		this.isApplyingSyncFootprint = true;
		try {
			await this.app.vault.process(file, (currentData) => {
				return currentData
					.split(/\r?\n/)
					.map((line) => {
						if (!hasSyncFootprint(line)) {
							const createdId = createdIds.get(line);
							return createdId
								? `${line.replace(/\s+$/, "")} ${formatSyncFootprint(createdId)}`
								: line;
						}
						const existingId = extractSyncId(line);
						const rewriteTo = existingId ? footprintRewrites.get(existingId) : undefined;
						return rewriteTo ? appendSyncFootprint(line, rewriteTo) : line;
					})
					.join("\n");
			});
		} finally {
			this.isApplyingSyncFootprint = false;
		}
	}
}

class GTasksSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: ObsidianGTasksPlugin) {
		super(app, plugin);
	}

	public display(): void {
		const { containerEl } = this;
		containerEl.empty();

		containerEl.createEl("h2", { text: "Google Tasks Sync Settings" });

		const redirectInfo = containerEl.createEl("p", {
			text: `Configure a Google Cloud OAuth 2.0 Desktop client. If using a Web/Custom redirect client, register the loopback redirect URI: `,
		});
		redirectInfo.createEl("code", { text: REDIRECT_URI });

		new Setting(containerEl)
			.setName("Google OAuth Client ID")
			.setDesc("OAuth 2.0 Client ID from Google Cloud Console (Google Tasks API enabled).")
			.addText((text) =>
				text
					.setPlaceholder("xxxx.apps.googleusercontent.com")
					.setValue(this.plugin.settings.clientId)
					.onChange(async (value) => {
						this.plugin.settings.clientId = value.trim();
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Google OAuth Client Secret")
			.setDesc("OAuth 2.0 Client Secret from Google Cloud Console.")
			.addText((text) => {
				text.inputEl.type = "password";
				text
					.setPlaceholder("GOCSPX-...")
					.setValue(this.plugin.settings.clientSecret)
					.onChange(async (value) => {
						this.plugin.settings.clientSecret = value.trim();
						await this.plugin.saveSettings();
					});
			});

		const isAuthenticated = this.plugin.authManager.isAuthenticated();
		new Setting(containerEl)
			.setName("Google Account Authentication")
			.setDesc(
				isAuthenticated
					? "Connected to Google Tasks (OAuth tokens stored)."
					: "Not authenticated. Click 'Authenticate' to launch the browser OAuth flow."
			)
			.addButton((button) =>
				button
					.setButtonText(isAuthenticated ? "Re-authenticate" : "Authenticate")
					.setCta()
					.onClick(async () => {
						try {
							button.setDisabled(true);
							button.setButtonText("Waiting for browser...");
							await this.plugin.loadSettings();
							await this.plugin.authManager.startOAuthFlow();
							this.plugin.tasksApi.clearCache();
							new Notice("Successfully authenticated with Google Tasks!");
							this.display();
						} catch (err) {
							const msg = err instanceof Error ? err.message : String(err);
							new Notice(`Authentication failed: ${msg}`);
							this.display();
						}
					})
			)
			.addButton((button) => {
				button
					.setButtonText("Disconnect")
					.setDisabled(!isAuthenticated)
					.onClick(async () => {
						await this.plugin.authManager.revokeAndClearTokens();
						this.plugin.tasksApi.clearCache();
						new Notice("Disconnected from Google Tasks.");
						this.display();
					});
			});

		new Setting(containerEl)
			.setName("Default category (TaskList)")
			.setDesc("Default Google Tasks list title when no #<category> tag is specified.")
			.addText((text) =>
				text
					.setPlaceholder(DEFAULT_CATEGORY)
					.setValue(this.plugin.settings.defaultCategory)
					.onChange(async (value) => {
						this.plugin.settings.defaultCategory = value.trim() || DEFAULT_CATEGORY;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Automatic background sync")
			.setDesc(
				"Automatically scan and sync #task lines once you finish the line and move the cursor off it."
			)
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.autoSync).onChange(async (value) => {
					this.plugin.settings.autoSync = value;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName("Auto-sync debounce delay (ms)")
			.setDesc("Milliseconds to wait after typing stops before syncing completed #task lines.")
			.addText((text) =>
				text
					.setPlaceholder("2000")
					.setValue(String(this.plugin.settings.autoSyncDebounceMs))
					.onChange(async (value) => {
						const parsed = parseInt(value, 10);
						if (!isNaN(parsed) && parsed >= 300) {
							this.plugin.settings.autoSyncDebounceMs = parsed;
							await this.plugin.saveSettings();
							this.plugin.configureDebouncedSync();
						}
					})
			);

		new Setting(containerEl)
			.setName("Pull from Google Tasks every (minutes)")
			.setDesc(
				"Periodically bring changes made in Google Tasks (checked off, renamed, new due date) into your notes. 0 disables it; the 'Pull changes from Google Tasks' command still works."
			)
			.addText((text) =>
				text
					.setPlaceholder("5")
					.setValue(String(this.plugin.settings.pullIntervalMinutes))
					.onChange(async (value) => {
						const parsed = parseFloat(value);
						if (!isNaN(parsed) && (parsed === 0 || parsed >= 1)) {
							this.plugin.settings.pullIntervalMinutes = parsed;
							await this.plugin.saveSettings();
							this.plugin.configurePullInterval();
						}
					})
			);
	}
}

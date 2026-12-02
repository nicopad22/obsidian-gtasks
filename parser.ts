export const DEFAULT_CATEGORY = "HOY";

export interface ParsedTask {
	/** 0-based line number in the document */
	lineNumber: number;
	/** Original full line text */
	originalLine: string;
	/** Clean task title with #task, #<category>, #YYYY-MM-DD, and %%...%% comments stripped */
	title: string;
	/** Target Google Tasks TaskList title (defaults to "HOY") */
	category: string;
	/** Optional RFC 3339 due date string (e.g., "2026-11-15T00:00:00.000Z") */
	due?: string;
	/** Optional raw YYYY-MM-DD date string */
	rawDate?: string;
	/** Whether the checkbox is checked (- [x]) */
	completed?: boolean;
	/** Present if the line already has a %%gtask:<TASK_ID>%% footprint */
	existingTaskId?: string;
	/** True if text was typed after the %%gtask:<TASK_ID>%% comment and should be normalized */
	needsFootprintNormalization?: boolean;
}

const UNCHECKED_TASK_REGEX = /^(\s*-\s\[ \]\s+)(.*)$/;
const ANY_TASK_REGEX = /^(\s*-\s\[([ xX])\]\s+)(.*)$/;
const GTASK_SYNC_COMMENT_REGEX = /%%gtask:([^%\s]+)%%/;
const TRAILING_GTASK_REGEX = /%%gtask:([^%\s]+)%%\s*$/;
const INTERNAL_COMMENT_REGEX = /%%.*?%%/g;
const TASK_TAG_REGEX = /^#task$/i;
const DATE_TAG_REGEX = /^#(\d{4}-\d{2}-\d{2})$/;
const CATEGORY_TAG_REGEX = /^#([^\s#]+)$/;

/**
 * Checks whether a line already contains a `%%gtask:<TASK_ID>%%` sync footprint.
 */
export function hasSyncFootprint(line: string): boolean {
	return GTASK_SYNC_COMMENT_REGEX.test(line);
}

/**
 * Extracts the Google Task ID from a line if it already has a `%%gtask:<TASK_ID>%%` footprint.
 */
export function extractSyncId(line: string): string | null {
	const match = line.match(GTASK_SYNC_COMMENT_REGEX);
	return match ? match[1] : null;
}

/**
 * Validates a YYYY-MM-DD string as a real calendar date and converts it to RFC 3339 format.
 */
export function toRfc3339DueDate(dateStr: string): string | null {
	const parts = dateStr.split("-").map(Number);
	if (parts.length !== 3) {
		return null;
	}
	const [year, month, day] = parts;
	if (month < 1 || month > 12 || day < 1 || day > 31) {
		return null;
	}
	const date = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
	if (
		isNaN(date.getTime()) ||
		date.getUTCFullYear() !== year ||
		date.getUTCMonth() !== month - 1 ||
		date.getUTCDate() !== day
	) {
		return null;
	}
	return date.toISOString();
}

function parseTaskBody(
	rawContent: string,
	defaultCategory: string
): {
	title: string;
	category: string;
	due?: string;
	rawDate?: string;
} | null {
	// Strip any internal Obsidian %%...%% comments
	const contentWithoutComments = rawContent.replace(INTERNAL_COMMENT_REGEX, " ").trim();
	if (!contentWithoutComments) {
		return null;
	}

	const tokens = contentWithoutComments.split(/\s+/);
	let hasTaskTag = false;
	let category: string | undefined;
	let due: string | undefined;
	let rawDate: string | undefined;
	const titleTokens: string[] = [];

	for (const token of tokens) {
		if (!token) continue;

		if (TASK_TAG_REGEX.test(token)) {
			hasTaskTag = true;
			continue;
		}

		const dateMatch = token.match(DATE_TAG_REGEX);
		if (dateMatch && !due) {
			const rfc3339 = toRfc3339DueDate(dateMatch[1]);
			if (rfc3339) {
				rawDate = dateMatch[1];
				due = rfc3339;
				continue;
			}
		}

		const categoryMatch = token.match(CATEGORY_TAG_REGEX);
		if (categoryMatch && !category) {
			category = categoryMatch[1];
			continue;
		}

		titleTokens.push(token);
	}

	if (!hasTaskTag) {
		return null;
	}

	const title = titleTokens.join(" ").trim();
	if (!title) {
		return null;
	}

	return {
		title,
		category: category || defaultCategory,
		...(due ? { due, rawDate } : {}),
	};
}

/**
 * Parses a single Markdown line into a `ParsedTask` if it is an unsynced, unchecked `#task` line.
 * Returns `null` if the line does not match or is already synced.
 */
export function parseTaskLine(
	line: string,
	lineNumber = 0,
	defaultCategory: string = DEFAULT_CATEGORY
): ParsedTask | null {
	// 1. Ignore lines that already have a %%gtask:...%% footprint
	if (hasSyncFootprint(line)) {
		return null;
	}

	// 2. Detect unchecked tasks: - [ ] ...
	const taskMatch = line.match(UNCHECKED_TASK_REGEX);
	if (!taskMatch) {
		return null;
	}

	const body = parseTaskBody(taskMatch[2], defaultCategory);
	if (!body) {
		return null;
	}

	return {
		lineNumber,
		originalLine: line,
		...body,
	};
}

/**
 * Parses a line that ALREADY has a `%%gtask:<TASK_ID>%%` footprint so edits to its
 * title, due date (#YYYY-MM-DD), or completion checkbox (- [x]) can be synced to Google Tasks.
 */
export function parseSyncedTaskLine(
	line: string,
	lineNumber = 0,
	defaultCategory: string = DEFAULT_CATEGORY
): ParsedTask | null {
	const existingTaskId = extractSyncId(line);
	if (!existingTaskId) {
		return null;
	}

	const taskMatch = line.match(ANY_TASK_REGEX);
	if (!taskMatch) {
		return null;
	}

	const completed = taskMatch[2].toLowerCase() === "x";
	const rawContent = taskMatch[3];
	const body = parseTaskBody(rawContent, defaultCategory);
	if (!body) {
		return null;
	}

	const needsFootprintNormalization = !TRAILING_GTASK_REGEX.test(line);

	return {
		lineNumber,
		originalLine: line,
		...body,
		completed,
		existingTaskId,
		needsFootprintNormalization,
	};
}

/**
 * Scans an entire Markdown document and returns all unsynced `#task` items.
 */
export function parseTasksFromContent(
	content: string,
	defaultCategory: string = DEFAULT_CATEGORY
): ParsedTask[] {
	const lines = content.split(/\r?\n/);
	const tasks: ParsedTask[] = [];

	for (let i = 0; i < lines.length; i++) {
		const parsed = parseTaskLine(lines[i], i, defaultCategory);
		if (parsed) {
			tasks.push(parsed);
		}
	}

	return tasks;
}

/**
 * Formats the inline sync footprint suffix (`%%gtask:<TASK_ID>%%`).
 */
export function formatSyncFootprint(taskId: string): string {
	return `%%gtask:${taskId}%%`;
}

/**
 * Appends or normalizes the `%%gtask:<TASK_ID>%%` inline comment at the very end of a task line.
 */
export function appendSyncFootprint(line: string, taskId: string): string {
	const withoutExisting = line
		.replace(/\s*%%gtask:[^%\s]+%%\s*/g, " ")
		.replace(/\s+$/, "");
	return `${withoutExisting} ${formatSyncFootprint(taskId)}`;
}

export interface TaskLineTarget {
	title: string;
	category: string;
	/** RFC 3339 due date, or undefined for no date */
	due?: string;
	completed: boolean;
}

/**
 * Rewrites an already-synced task line so it reflects `target` (used when pulling changes
 * from Google Tasks). Edits are surgical where possible:
 * - completion only flips the checkbox,
 * - a due-date change replaces/removes/inserts just the `#YYYY-MM-DD` tag,
 * - a title or category change rebuilds the body as `#task #CATEGORY #date title %%gtask:ID%%`.
 * Returns `null` if the line isn't a synced task line.
 */
export function rewriteSyncedTaskLine(
	line: string,
	target: TaskLineTarget,
	defaultCategory: string = DEFAULT_CATEGORY
): string | null {
	const parsed = parseSyncedTaskLine(line, 0, defaultCategory);
	const match = line.match(ANY_TASK_REGEX);
	if (!parsed || !match) {
		return null;
	}

	const prefix =
		Boolean(parsed.completed) === target.completed
			? match[1]
			: match[1].replace(/\[[ xX]\]/, target.completed ? "[x]" : "[ ]");
	const targetDate = target.due ? target.due.slice(0, 10) : undefined;

	if (target.title !== parsed.title || target.category !== parsed.category) {
		const parts = ["#task", `#${target.category}`];
		if (targetDate) {
			parts.push(`#${targetDate}`);
		}
		parts.push(target.title, formatSyncFootprint(parsed.existingTaskId!));
		return prefix + parts.join(" ");
	}

	let content = match[3];
	if (targetDate !== parsed.rawDate) {
		content = replaceDateTag(content, parsed.rawDate, targetDate);
	}
	return prefix + content;
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function replaceDateTag(content: string, oldDate?: string, newDate?: string): string {
	if (oldDate) {
		const tagRegex = new RegExp(`(^|\\s)#${escapeRegExp(oldDate)}(?=\\s|$)`);
		const replaced = content.replace(tagRegex, newDate ? `$1#${newDate}` : "");
		return replaced.replace(/^\s+/, "").replace(/ {2,}/g, " ");
	}
	if (!newDate) {
		return content;
	}
	// Insert after the leading tags, matching the `#task #CATEGORY #date text` style
	const leadingTags = content.match(/^(?:#\S+\s+)*/)?.[0] ?? "";
	return `${leadingTags}#${newDate} ${content.slice(leadingTags.length)}`;
}

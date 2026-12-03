const LEAK_PATTERNS: RegExp[] = [
	/\(\s*placeholder[^)]*\)/gi,
	/actual slots will be listed when queried/gi,
	/<\|?tool_call\|?>[\s\S]*?<\/?\|?tool_call\|?>/gi,
	/\[listAvailableSlots\][^\n]*/gi,
	// Internal slot ids the model copies from the board, e.g. "[2026-12-03-1000]".
	/[ \t]*\[\d{4}-\d{2}-\d{2}-\d{4}\]/g,
	/<think>[\s\S]*?<\/think>/gi,
	// Gemma thinking channel: "<|channel>thought ... <channel|>".
	/<\|channel>[\s\S]*?<channel\|>/gi,
	// Runs of dots or ellipses the models sometimes trail off with.
	/(?:\.\s*){4,}/g,
];

/** Gemma sometimes streams its plan as plain text before the answer. Keep only the answer. */
function dropLeakedReasoning(text: string): string {
	const marker = text.lastIndexOf("<channel|>");
	if (marker !== -1) return text.slice(marker + "<channel|>".length);
	const plan = text.match(/^\s*(thinking process|reasoning|analysis)\s*:[\s\S]*?\n\s*(response|answer|reply)\s*:\s*/i);
	if (plan) return text.slice(plan[0].length);
	return text;
}

export function stripToolLeakage(text: string): string {
	let next = dropLeakedReasoning(text);
	for (const pattern of LEAK_PATTERNS) {
		next = next.replace(pattern, (match) => (/^\.\s*\./.test(match) ? "." : ""));
	}
	return next
		.replace(/<\|?channel\|?>/gi, "")
		.replace(/\n{3,}/g, "\n\n")
		.replace(/[ \t]+\n/g, "\n")
		.trim();
}

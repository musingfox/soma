export function renderChoices(
	options: readonly { readonly id: string; readonly label: string }[],
	onChoose: (option: string) => unknown,
	doc?: Document,
	onReply?: (text: string) => unknown,
): HTMLElement;
export function reopenChoices(box: HTMLElement): void;
/** The page's message of a reply's outcome, as far as a box shows it. */
type Replied = { readonly text: string; readonly again?: boolean };
export function answerReply(box: HTMLElement, message: Replied, doc?: Document): void;
export function settleChoices(box: HTMLElement, label: string, doc?: Document): void;
export function withdrawChoices(box: HTMLElement, doc?: Document): void;
export function answerShown(answer: { readonly text: string; readonly asked?: boolean }): {
	bubble: boolean;
	ring: boolean;
};
export function waiting(box: HTMLElement | undefined): boolean;
export const ELSEWHERE: string;
export const PRESS_UNKNOWN: string;
export const MAX_INPUT_CHARS: number;
type Option = { readonly id: string; readonly label: string };
type Prompt = { readonly card: string } | { readonly key: string; readonly foreign?: string };
type Target =
	| { card: string; fingerprint: string; options: Option[] }
	| { foreign: string; key: string; fingerprint: string; options: Option[] };
export function createPrompts(
	send: (
		message:
			| { type: "respond"; card: string; option: string; fingerprint: string }
			| { type: "respondForeign"; key: string; option: string; fingerprint: string },
	) => boolean,
	doc?: Document,
	reply?: (target: Target, text: string, answered: (message: Replied) => HTMLElement[]) => unknown,
): {
	offer(choices: Prompt & { readonly fingerprint: string; readonly options: readonly Option[] }): HTMLElement;
	open(items: {
		readonly prompts: readonly { readonly card: string; readonly fingerprint: string }[];
		readonly foreign: readonly { readonly key: string; readonly fingerprint: string }[];
	}): HTMLElement[];
	responded(
		message: Prompt & { readonly fingerprint: string } & ({ sent: true } | { sent: false; text: string }),
	): HTMLElement[];
	lost(): HTMLElement[];
};
export function createReopens(
	send: (message: { type: "reopen"; card: string; turn: string }) => boolean,
	doc?: Document,
): {
	offer(choices: { readonly reopen: string; readonly turn: string; readonly options: readonly Option[] }): HTMLElement;
	reopened(message: {
		readonly card: string;
		readonly turn: string;
		readonly text: string;
		readonly again?: boolean;
	}): HTMLElement[];
	lost(): void;
};

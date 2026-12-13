export function renderChoices(
	options: readonly { readonly id: string; readonly label: string }[],
	onChoose: (option: string) => unknown,
	doc?: Document,
): HTMLElement;
export function reopenChoices(box: HTMLElement): void;
export function settleChoices(box: HTMLElement, label: string, doc?: Document): void;
export function answerShown(answer: { readonly text: string; readonly asked?: boolean }): {
	bubble: boolean;
	ring: boolean;
};
export function waiting(box: HTMLElement | undefined): boolean;
export const ELSEWHERE: string;
export const PRESS_UNKNOWN: string;
type Option = { readonly id: string; readonly label: string };
type Prompt = { readonly card: string } | { readonly key: string; readonly foreign?: string };
export function createPrompts(
	send: (
		message:
			| { type: "respond"; card: string; option: string; fingerprint: string }
			| { type: "respondForeign"; key: string; option: string; fingerprint: string },
	) => boolean,
	doc?: Document,
): {
	offer(choices: Prompt & { readonly fingerprint: string; readonly options: readonly Option[] }): HTMLElement;
	job(job: { readonly card: string; readonly state: string; readonly fingerprint?: string }): HTMLElement[];
	responded(
		message: Prompt & { readonly fingerprint: string } & ({ sent: true } | { sent: false; text: string }),
	): HTMLElement[];
	lost(): HTMLElement[];
};

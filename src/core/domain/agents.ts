import { recallMatches } from "./memory.ts";

/** The name the main agent is asked by; no entry of the config's `agents` may have it. */
export const MAIN_AGENT = "main";

/** What each agent that may be asked can be asked about, by its name. */
export type MayAsk = Readonly<Record<string, string>>;

/** The most questions one round of an agent asks, whichever agents they go to. */
export const MAX_QUESTIONS = 3;

/** How a question ended: with the other agent's reply, or why there is none. */
export type Ending = { readonly reply: string } | { readonly failure: string };

/** A question an agent asked another; neither `reply` nor `failure` while it is being answered. */
export type AskedQuestion = {
	/** When, in epoch ms. */
	at: number;
	to: string;
	question: string;
	reply?: string;
	failure?: string;
};

export const askDescription = (mayAsk: MayAsk) =>
	"問另一個 agent 一個問題，等它回答。回答使用者需要的事，這段對話、你的記憶和你的其他工具都沒有，" +
	"而下面有 agent 可能知道時，直接問它，問完再回答：不要先回答不知道，不要請使用者自己去查，也不必先問使用者要不要問。" +
	"你自己就有的答案不要問。\n" +
	`可以問的 agent：\n${Object.entries(mayAsk)
		.map(([name, about]) => `- ${name}：${about}`)
		.join("\n")}\n` +
	"對方只看得到你寫的問題，看不到這段對話，也看不到你先前問過它什麼，所以問題要寫齊回答所需要的日期、人和條件。" +
	"對方知道的事會變：它先前的回答只代表當時，使用者又問起時就再問一次，不要拿舊的回答說查不到。" +
	`每一輪最多問 ${MAX_QUESTIONS} 個問題。\n` +
	"使用者只要結論：用你自己的話說結論，不要說你去問了誰，也不要轉述問題和回答；使用者追問理由時才說。" +
	"只有兩種情況要多說：談不攏時，把雙方的條件都列出來讓使用者選；對方沒有回答時，告訴使用者它沒有回答。";

/**
 * What the asked agent's model gets, alone in a conversation of its own. It says where the human's words are, as it sees
 * none of its chat, and that `recall` matches words as written: without that, a model that found none answered that what
 * its memory holds was not confirmed (card `several-agents-in-one-soma`).
 */
export const questionInput = (from: string, question: string) =>
	`這個問題來自另一個 agent（${from}），不是使用者問的。使用者不在這個對話裡，不會看到你的回答。\n` +
	`你最後的回答會原樣交給 ${from}，它看不到你的記憶和對話。先說答案，再說理由或條件；不知道就說不知道。\n` +
	"你的長期記憶是使用者告訴過你的事，直接拿來回答。記憶裡沒有的，用 recall 找使用者以前在聊天裡說過的話；它只比對字面，找不到不代表他沒說過。\n" +
	`這裡只能查資料，不能改任何東西，也不能問使用者或其他 agent；需要動手的事，由 ${from} 去做。\n\n` +
	question;

export const endingText = (to: string, ending: Ending) =>
	"reply" in ending
		? `${to} 的回答（使用者看不到；只告訴使用者結論，理由等使用者問了才說）：\n${ending.reply}`
		: `${to} 沒有回答：${ending.failure}。用手上有的資料作結，並告訴使用者 ${to} 沒有回答。`;

export const OVER_LIMIT = `這一輪已經問了 ${MAX_QUESTIONS} 個問題，這一題沒有送出。用手上有的回答作結；談不攏就把雙方的條件列給使用者選。`;

export const notAllowed = (to: string, mayAsk: MayAsk) =>
	`你不能問「${to}」，這一題沒有送出。可以問的 agent：${Object.keys(mayAsk).join("、")}。`;

/** The most questions `agent_answers` lists. */
const LISTED = 10;

/** The newest questions first, those holding every word of `query` when there is one. */
export function renderAnswers(questions: readonly AskedQuestion[], query = ""): string {
	const rows = questions
		.map(({ at, to, question, reply, failure }) =>
			[
				`${new Date(at).toISOString()} 問 ${to}：${question}`,
				reply === undefined ? `沒有回答${failure === undefined ? "" : `：${failure}`}` : `回答：${reply}`,
			].join("\n"),
		)
		.filter((row) => query.trim() === "" || recallMatches(row, query))
		.reverse();
	if (rows.length === 0) return "沒有找到問過其他 agent 的紀錄。";
	const more = rows.length > LISTED ? [`（共 ${rows.length} 筆，只列最新的 ${LISTED} 筆）`] : [];
	return [...rows.slice(0, LISTED), ...more].join("\n\n");
}

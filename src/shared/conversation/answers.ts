import type { Answers, ConversationEvent } from "../events";

export const answersChanged = {
  code: "answers_changed",
  message: "回答が変わりました。内容を確認してからもう一度送ってください。",
} as const;

export function sameAnswers(left: Answers, right: Answers): boolean {
  const entries = Object.entries(left);
  return (
    entries.length === Object.keys(right).length &&
    entries.every(([index, answer]) => {
      const other = right[index];
      return (
        other !== undefined &&
        answer.text === other.text &&
        answer.choices.length === other.choices.length &&
        answer.choices.every((choice, position) => choice === other.choices[position])
      );
    })
  );
}

export function formatAnswer(
  question: Extract<ConversationEvent, { type: "question" }>["payload"],
  answers: Answers,
) {
  return question.questions.map((_, index) => {
    const answer = answers[String(index)];
    const choices = answer?.choices.join("、") ?? "";
    const text = answer?.text ?? "";
    return choices && text ? `${choices}: ${text}` : choices || text || "(開発者は答えなかった)";
  });
}

export function formatAnswerMessage(
  question: Extract<ConversationEvent, { type: "question" }>["payload"],
  answers: Answers,
): string {
  const formatted = formatAnswer(question, answers);
  const secret = new Set(question.secret);
  return question.questions
    .map(
      (item, index) =>
        `Q: ${item.question}\nA: ${secret.has(index) ? "(秘密の回答)" : formatted[index]}`,
    )
    .join("\n\n");
}

export function publicAnswers(answers: Answers, secret: number[] | undefined): Answers {
  if (!secret?.length) return answers;
  const secretKeys = new Set(secret.map(String));
  return Object.fromEntries(Object.entries(answers).filter(([index]) => !secretKeys.has(index)));
}

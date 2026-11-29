import { GFM, InlineContext, parser, type DelimiterType } from "@lezer/markdown";

const PUNCTUATION = /[\p{P}\p{S}]/u;
const SPACE = /\s|^$/;
const CJK =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}　-〿＀-￯]/u;
const STRIKETHROUGH: DelimiterType = { resolve: "Strikethrough", mark: "StrikethroughMark" };

function flanking(before: string, after: string) {
  const space = { before: SPACE.test(before), after: SPACE.test(after) };
  const punct = { before: PUNCTUATION.test(before), after: PUNCTUATION.test(after) };
  const left = !space.after && (!punct.after || space.before || punct.before || CJK.test(before));
  const right = !space.before && (!punct.before || space.after || punct.after || CJK.test(after));
  return { left, right, punct };
}

export const markdown = parser.configure([
  GFM,
  {
    parseInline: [
      {
        name: "CjkEmphasis",
        before: "Emphasis",
        parse(cx, next, start) {
          if (next !== 95 && next !== 42) return -1;
          let end = start + 1;
          while (cx.char(end) === next) end += 1;
          const { left, right, punct } = flanking(
            cx.slice(start - 1, start),
            cx.slice(end, end + 1),
          );
          const asterisk = next === 42;
          return cx.addDelimiter(
            asterisk ? InlineContext.emphasisAsterisk : InlineContext.emphasisUnderscore,
            start,
            end,
            left && (asterisk || !right || punct.before),
            right && (asterisk || !left || punct.after),
          );
        },
      },
      {
        name: "CjkStrikethrough",
        before: "Strikethrough",
        parse(cx, next, start) {
          if (next !== 126 || cx.char(start + 1) !== 126 || cx.char(start + 2) === 126) return -1;
          const { left, right } = flanking(
            cx.slice(start - 1, start),
            cx.slice(start + 2, start + 3),
          );
          return cx.addDelimiter(STRIKETHROUGH, start, start + 2, left, right);
        },
      },
    ],
  },
]);

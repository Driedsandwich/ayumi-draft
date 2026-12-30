export function withoutSchoolAttendance(text: string) {
  return text.replace(
    /(?:学校|高校|中学|大学|幼稚園|保育園|塾)(?:に|へ)(?:は|も)?(?:毎[日週]|週に[一二三四五1-5]回)?[、 \t　]*通って(?:いた|います|いました)/g,
    " ",
  );
}

// 受診の有無は、明確な表現が一方だけにある場合に確定する。
export function careSignals(text: string) {
  const no =
    /(?:受診|通院)(?:していなかった|していない|しなかった|なし|せず)|未受診|病院には行かなかった/.test(
      text,
    );
  const yes =
    /(?:受診|通院|入院)(?:した|していた|している|を続け(?:た|ていた|ている)|中(?!止|断))|初診(?:だった|した|を受けた)|診察を受け(?:た|ていた|ている)|通っていた|通っています/.test(
      withoutSchoolAttendance(text),
    );
  const unclear =
    (yes || no) &&
    text
      .split(/[。！!\n；;]/)
      .some(
        (sentence) =>
          /受診|通院|初診|入院|診察|通って/.test(sentence) &&
          /かもしれ|かどうか|(?:した|していない)か[？?]|と思う|と思われ|らしい|ようだ|予定|つもり|検討|覚えていない|分からない|わからない|不明|未確認|とは限ら|では(?:ない|なく)|(?:中|した|していた|している)ことはない/.test(
            sentence,
          ),
      );
  return { yes, no, unclear };
}

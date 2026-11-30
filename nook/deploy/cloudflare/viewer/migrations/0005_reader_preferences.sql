-- 興味のある語と隠す話題(#86)。kind は interest(上に出す)か mute(隠す)。語は前後の空白を除いて保存し、
-- 大文字小文字の違いは同じ語とみなす(word_key は小文字にした語)。日時は ISO 8601(UTC)の文字列
CREATE TABLE reader_preferences (
  kind TEXT NOT NULL CHECK (kind IN ('interest', 'mute')),
  word TEXT NOT NULL,
  word_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (kind, word_key)
);

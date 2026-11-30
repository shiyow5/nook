"""collector を並行に動かしても、ログの各行がどの collector のものか分かるようにする(#84)。

collector の中の print や traceback は標準出力・標準エラーにそのまま書くので、
書き込み口を包み、今のスレッドの collector 名を行頭に付ける。名前は contextvars で持ち、
`bounded_map` で分けたスレッドにも引き継がれる。行の途中で別のスレッドの出力が
混ざらないよう、改行までをスレッドごとにためてから 1 行ずつ書く。
"""

import contextvars
import sys
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from typing import TextIO

_current_label: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "nook_log_label", default=None
)


@contextmanager
def log_label(label: str) -> Iterator[None]:
    token = _current_label.set(label)
    try:
        yield
    finally:
        _current_label.reset(token)


class PrefixedStream:
    """書き込まれた文字を 1 行ずつ、`[label] ` を付けて元の stream に書く。"""

    def __init__(self, stream: TextIO) -> None:
        self._stream = stream
        self._lock = threading.Lock()
        self._buffers = threading.local()

    @property
    def wrapped(self) -> TextIO:
        return self._stream

    def write(self, text: str) -> int:
        label = _current_label.get()
        if label is None:
            with self._lock:
                self._stream.write(text)
            return len(text)
        pending = getattr(self._buffers, "text", "") + text
        *lines, rest = pending.split("\n")
        self._buffers.text = rest
        if lines:
            with self._lock:
                self._stream.write("".join(f"[{label}] {line}\n" for line in lines))
        return len(text)

    def flush(self) -> None:
        label = _current_label.get()
        rest = getattr(self._buffers, "text", "")
        with self._lock:
            if rest and label is not None:
                self._stream.write(f"[{label}] {rest}\n")
                self._buffers.text = ""
            self._stream.flush()

    def __getattr__(self, name: str) -> object:
        return getattr(self._stream, name)


@contextmanager
def prefixed_std_streams() -> Iterator[None]:
    """標準出力と標準エラーを PrefixedStream に差し替え、終わったら戻す。"""
    original_out, original_err = sys.stdout, sys.stderr
    sys.stdout = PrefixedStream(original_out)  # type: ignore[assignment]
    sys.stderr = PrefixedStream(original_err)  # type: ignore[assignment]
    try:
        yield
    finally:
        sys.stdout.flush()
        sys.stderr.flush()
        sys.stdout, sys.stderr = original_out, original_err

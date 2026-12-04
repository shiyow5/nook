import os
import sys
import time
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[2]

if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

# 収集は runner を TZ=Asia/Tokyo で動かす(collect.yml)。日時のテストも同じ時刻で確かめる(#109)
os.environ["TZ"] = "Asia/Tokyo"
time.tzset()

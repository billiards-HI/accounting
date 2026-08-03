"""
==========================================================
build.py - dist フォルダ生成スクリプト（パターンB：CF Worker直接デプロイ用）
==========================================================
src/ 配下の静的ファイル（HTML/CSS/JS）を、そのまま dist/ にコピーする。
現時点ではバンドル・圧縮などは行わず、シンプルな構成を維持している
（将来的にミニファイやキャッシュバスティングを追加する場合は、
  このファイルにセクションを追加していく）。
==========================================================
"""

import shutil
from pathlib import Path

ROOT = Path(__file__).parent
SRC_DIR = ROOT / "src"
DIST_DIR = ROOT / "dist"


def main():
    # ---- セクション1：distフォルダをクリーンな状態にする ----
    if DIST_DIR.exists():
        shutil.rmtree(DIST_DIR)
    DIST_DIR.mkdir(parents=True)

    # ---- セクション2：srcの中身をそのままdistへコピー ----
    for item in SRC_DIR.iterdir():
        dest = DIST_DIR / item.name
        if item.is_dir():
            shutil.copytree(item, dest)
        else:
            shutil.copy2(item, dest)

    print(f"[build.py] dist フォルダを生成しました → {DIST_DIR}")


if __name__ == "__main__":
    main()

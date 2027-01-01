"""Build the Rust engine, then assemble a portable, static web application."""
import os
from pathlib import Path
import shutil
import subprocess

ROOT = Path(__file__).resolve().parent
TARGET = 'wasm32-unknown-unknown'
os.chdir(ROOT)
if not Path('node_modules/onnxruntime-web/dist/ort.wasm.min.mjs').is_file():
    raise SystemExit('请先运行 npm ci，安装本地音色推理所需的依赖。')
subprocess.run(['node', 'scripts/voice-runtime.mjs'], check=True)
subprocess.run(['cargo', 'build', '--locked', '--release', '--lib', '--target', TARGET], check=True)
output = Path(os.environ.get('CARGO_TARGET_DIR', 'target')) / TARGET / 'release' / 'music1516.wasm'
shutil.copytree('web', 'dist', dirs_exist_ok=True, ignore=shutil.ignore_patterns('voice-pack', '*.onnx', '.DS_Store'))
shutil.copyfile(output, 'dist/music1516.wasm')
print('启动预览请运行 python3 -m http.server 1521 --bind 127.0.0.1 --directory dist')

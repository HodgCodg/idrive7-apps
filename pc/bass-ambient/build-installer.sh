#!/bin/sh
# Builds BassAmbientSetup-<version>.exe on Linux: the program with Windows Python and PyInstaller under Wine
# (Docker image tobix/pywine), then the installer with NSIS (apt install nsis). Output: pc/bass-ambient/out/.
#   sh pc/bass-ambient/build-installer.sh [version]
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
VER=${1:-1.0.0}
W=$(mktemp -d)
trap 'docker run --rm -v "$W:/w" alpine rm -rf /w/app /w/build /w/dist >/dev/null 2>&1; rm -rf "$W"' EXIT
cp "$HERE/bass_ambient_pc.py" "$HERE/installer/installer.nsi" "$W/"
python3 -c "
from PIL import Image
Image.open('$HERE/../../apps/bass_ambient/icon.png').convert('RGBA').save('$W/icon.ico', sizes=[(16,16),(24,24),(32,32),(48,48),(64,64),(128,128),(256,256)])"
# numpy 1.26: numpy 2's Windows build calls a function Wine's ucrtbase lacks (crealf)
docker run --rm -v "$W:/src" -w /src tobix/pywine:3.12 sh -c "
  wine python -m pip install -q pyinstaller==6.10.0 numpy==1.26.4 'soundcard>=0.4.3' >/dev/null 2>&1 &&
  wine pyinstaller --noconfirm --clean --noupx --windowed --onedir --name BassAmbient --icon icon.ico \
    --collect-data soundcard bass_ambient_pc.py > build.log 2>&1; s=\$?; chown -R $(id -u):$(id -g) /src; exit \$s"
mv "$W/dist/BassAmbient" "$W/app"
(cd "$W" && makensis -V2 -DVERSION="$VER" installer.nsi)
mkdir -p "$HERE/out"
mv "$W/BassAmbientSetup-$VER.exe" "$HERE/out/"
echo "$HERE/out/BassAmbientSetup-$VER.exe"

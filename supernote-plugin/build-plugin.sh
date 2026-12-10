#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

./node_modules/.bin/tsc --noEmit --skipLibCheck --strict --jsx react-jsx --esModuleInterop src/index.tsx
mkdir -p build/generated build/outputs
CI=1 ./node_modules/.bin/react-native bundle --entry-file index.js --bundle-output build/generated/supernote-gpt-plugin.bundle --platform android --assets-dest build/generated --dev false --max-workers 2
python3 - <<'PY'
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

generated = Path('build/generated')
bundle = generated / 'supernote-gpt-plugin.bundle'
output = Path('build/outputs/supernote-gpt-plugin.snplg')
assert bundle.stat().st_size > 0
with ZipFile(output, 'w', ZIP_DEFLATED) as archive:
    archive.write('PluginConfig.json')
    archive.write(bundle, bundle.name)
    for asset in sorted(generated.glob('drawable*/*')):
        archive.write(asset, asset.relative_to(generated))
with ZipFile(output) as archive:
    assert archive.testzip() is None
print(f'{output} ({output.stat().st_size:,} bytes)')
PY

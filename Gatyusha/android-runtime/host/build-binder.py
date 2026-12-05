#!/usr/bin/env python3
"""Build the development host's Linux 6.6 Binder module from verified upstream sources."""
import argparse
import hashlib
import json
from pathlib import Path
import platform
import shutil
import subprocess
import urllib.request

parser = argparse.ArgumentParser()
parser.add_argument('--output', type=Path, required=True)
parser.add_argument('--proxy')
args = parser.parse_args()
if not platform.release().startswith('6.6.'):
    parser.error('This adapter was validated with Linux 6.6; use the distribution Binder module on other kernels.')
source = Path(__file__).parent / 'binder-compat'
args.output.mkdir(parents=True, exist_ok=True)
opener = urllib.request.build_opener(urllib.request.ProxyHandler({'https': args.proxy}) if args.proxy else urllib.request.ProxyHandler())
for name, expected in json.loads((source / 'sources.json').read_text()).items():
    data = opener.open('https://raw.githubusercontent.com/torvalds/linux/v6.6/drivers/android/' + name, timeout=60).read()
    if hashlib.sha256(data).hexdigest() != expected:
        raise RuntimeError('Upstream source digest mismatch: ' + name)
    text = data.decode()
    if name == 'binder.c':
        text = text.replace('static int __init binder_init(void)\n{', 'static int __init binder_init(void)\n{\n\tint compat_ret = vb_binder_compat_init();\n\tif (compat_ret) return compat_ret;')
    if name == 'binder_alloc.c':
        text = text.replace('module_param_named(debug_mask,', 'module_param_named(alloc_debug_mask,')
    (args.output / name).write_text(text)
for name in ['Makefile', 'compat.c', 'compat.h']:
    shutil.copy2(source / name, args.output / name)
subprocess.run(['make', '-j4'], cwd=args.output, check=True)
print(args.output / 'binder_linux.ko')

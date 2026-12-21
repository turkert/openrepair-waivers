#!/usr/bin/env python3
# Builds src/pdf-font-data.js, the open font the PDF writer embeds when a record holds letters the
# standard PDF fonts cannot show (for example Turkish, Polish, Czech, Vietnamese, Greek or Cyrillic).
#
# Source: DejaVu Sans and DejaVu Sans Bold, version 2.37, from the npm package dejavu-fonts-ttf
# 2.37.3 (https://www.npmjs.com/package/dejavu-fonts-ttf). The DejaVu fonts are free to use, change
# and share under the license in fonts/LICENSE-DejaVu.txt, which is also kept inside each font.
#
# The fonts are cut down to the letters listed in RANGES below, with hinting and the layout
# tables left out, so the app stays small. The copyright and license names are kept.
#
# This is only needed to change the font or the letters it covers. It runs on a developer's
# machine, never in the app:
#
#   npm pack dejavu-fonts-ttf@2.37.3 && tar xzf dejavu-fonts-ttf-2.37.3.tgz
#   pip install fonttools
#   python3 scripts/build-pdf-font.py package/ttf
#
# The same input gives the same output, so a check of the file in src/ is easy to repeat.
import base64
import hashlib
import io
import os
import sys

from fontTools import subset
from fontTools.ttLib import TTFont

RANGES = [
    (0x0020, 0x007E),  # Basic Latin
    (0x00A0, 0x024F),  # Latin-1 Supplement, Latin Extended-A and B (Turkish, Polish, Czech, Romanian and more)
    (0x02B0, 0x02FF),  # Spacing modifier letters
    (0x0300, 0x036F),  # Combining marks
    (0x0370, 0x03FF),  # Greek
    (0x0400, 0x052F),  # Cyrillic and Cyrillic Supplement
    (0x1E00, 0x1EFF),  # Latin Extended Additional (Vietnamese)
    (0x2000, 0x206F),  # General punctuation
    (0x20A0, 0x20CF),  # Currency signs
    (0x2100, 0x214F),  # Letterlike symbols
    (0x2190, 0x2199),  # Arrows
    (0x2212, 0x2212),  # Minus sign
    (0xFFFD, 0xFFFD),  # Replacement character
]
FILES = [('regular', 'DejaVuSans.ttf'), ('bold', 'DejaVuSans-Bold.ttf')]
KEEP_NAMES = [0, 1, 2, 3, 4, 5, 6, 13, 14]


def cut(path):
    opts = subset.Options()
    opts.hinting = False
    opts.layout_features = []
    opts.drop_tables += ['GSUB', 'GPOS', 'GDEF', 'kern', 'FFTM', 'MATH', 'gasp', 'BASE', 'JSTF']
    opts.name_IDs = KEEP_NAMES
    opts.name_languages = [0x409]
    opts.name_legacy = False
    opts.notdef_outline = True
    opts.recalc_timestamp = False
    font = TTFont(path, recalcTimestamp=False)
    s = subset.Subsetter(opts)
    s.populate(unicodes=[u for a, b in RANGES for u in range(a, b + 1)])
    s.subset(font)
    out = io.BytesIO()
    font.save(out)
    return out.getvalue()


def main():
    src = sys.argv[1] if len(sys.argv) > 1 else 'package/ttf'
    lines = [
        '// Made by scripts/build-pdf-font.py. Do not edit by hand.',
        '// DejaVu Sans and DejaVu Sans Bold 2.37 (npm package dejavu-fonts-ttf 2.37.3), cut down to Latin,',
        '// Greek and Cyrillic letters. Free font: see fonts/LICENSE-DejaVu.txt. Used by src/pdf.js only.',
        "'use strict';",
        '',
        'module.exports = Object.freeze({',
        f"  ranges: Object.freeze({[[a, b] for a, b in RANGES]!r}),".replace("'", ''),
    ]
    for key, name in FILES:
        with open(os.path.join(src, name), 'rb') as fh:
            original = fh.read()
        data = cut(os.path.join(src, name))
        lines.append(f'  // {name}: original SHA-256 {hashlib.sha256(original).hexdigest()}, cut down SHA-256 {hashlib.sha256(data).hexdigest()}')
        lines.append(f"  {key}: '{base64.b64encode(data).decode('ascii')}',")
    lines.append('});')
    lines.append('')
    target = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'src', 'pdf-font-data.js')
    with open(target, 'w', encoding='ascii', newline='\n') as fh:
        fh.write('\n'.join(lines))
    print('Wrote', os.path.normpath(target))


if __name__ == '__main__':
    main()

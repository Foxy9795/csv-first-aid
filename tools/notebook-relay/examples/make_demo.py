"""Generate a small runnable notebook with text, a plot, and shared kernel state."""
from argparse import ArgumentParser
from pathlib import Path

import nbformat as nbf


CHART = """import struct, zlib
from IPython.display import Image, display

width, height = 160, 80
points = [12, 26, 20, 43, 37, 62]
rows = []
for y in range(height):
    pixels = bytearray()
    for x in range(width):
        slot = min(x // 26, len(points)-1)
        ink = 7 <= x % 26 <= 20 and height-y > 6 and height-y < points[slot]+6
        pixels += bytes((12, 123, 98) if ink else (241, 249, 247))
    rows.append(b'\\x00' + pixels)
def chunk(kind, payload):
    return (struct.pack('!I', len(payload)) + kind + payload +
            struct.pack('!I', zlib.crc32(kind+payload)))
png = (b'\\x89PNG\\r\\n\\x1a\\n' +
       chunk(b'IHDR', struct.pack('!2I5B', width,height,8,2,0,0,0)) +
       chunk(b'IDAT', zlib.compress(b''.join(rows))) + chunk(b'IEND', b''))
display(Image(data=png))
print("Chart made from", len(points), "points", flush=True)"""


def demo(pause):
    return nbf.v4.new_notebook(cells=[
        nbf.v4.new_markdown_cell("## Reconnect demo\nWatch the job independently of this notebook."),
        nbf.v4.new_code_cell(
            f"import time\nvalues = []\nfor i in range(3):\n"
            f"    values.append(i ** 2)\n    print(f'progress {{i+1}}/3', flush=True)\n"
            f"    time.sleep({pause!r})"),
        nbf.v4.new_code_cell(CHART),
        nbf.v4.new_code_cell("print('checksum:', sum(values), flush=True)"),
    ])


if __name__ == "__main__":
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--pause", type=float, default=2)
    args = parser.parse_args()
    if not 0 <= args.pause <= 60:
        parser.error("--pause must be between 0 and 60 seconds")
    with args.output.open("x", encoding="utf-8") as f:
        nbf.write(demo(args.pause), f)

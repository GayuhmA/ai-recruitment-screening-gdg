"""Usage: uv run python scripts/pdf_to_text.py <in.pdf> <out.txt>

Extracts text and scrubs email/phone/"my name is" before writing. Check the output by hand for names and
addresses before scoring: the scrubber does not catch every kind of personal data.
"""

import re
import sys
from pathlib import Path

from pypdf import PdfReader

from cv_screen.data import scrub_pii

src, dst = Path(sys.argv[1]), Path(sys.argv[2])
text = "\n".join(page.extract_text() or "" for page in PdfReader(src).pages)
text = re.sub(r"[ \t]+", " ", text)
text = re.sub(r"\n{3,}", "\n\n", text).strip() + "\n"
dst.parent.mkdir(parents=True, exist_ok=True)
dst.write_text(scrub_pii(text))
print(dst)

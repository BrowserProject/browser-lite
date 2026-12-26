"""Turns a pattern file of hyph-utf8 (TeX) into the form the engine reads
(engine/src/Hyphenation.cpp, deps/recipes/dictionaries.sh): the least number of letters before and
after a hyphen, the patterns and the words with all their hyphens written out, each separated by one
space.

  hyphenation-patterns.py <hyph-xx.tex> > <xx.txt>
"""

import re
import sys

text = open(sys.argv[1], encoding="utf-8").read()
mins = re.search(r"typesetting:\s*%\s*left:\s*(\d+)\s*%\s*right:\s*(\d+)", text)
code = re.sub(r"%[^\n]*", "", text)
patterns = re.search(r"\\patterns\s*\{([^}]*)\}", code)
exceptions = re.search(r"\\hyphenation\s*\{([^}]*)\}", code)
if not mins or not patterns or not patterns.group(1).split():
    sys.exit(f"{sys.argv[1]}: no patterns or no hyphenmins")
words = exceptions.group(1).split() if exceptions else []
# A word listed without any hyphen is never divided: its hyphen at the end marks it as a word
# The engine takes the parts of a word with a hyphen as words of their own
patterns = [pattern for pattern in patterns.group(1).split() if "-" not in pattern]
words = [word if "-" in word else f"{word}-" for word in words]
entries = list(mins.groups()) + patterns + words
sys.stdout.reconfigure(encoding="utf-8")
print(" ".join(entries), end="")

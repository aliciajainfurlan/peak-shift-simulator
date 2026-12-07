#!/usr/bin/env python3
"""
make_sample_data_js.py

Synthetic data for a class demonstration. Not real patient or hospital data.

Copies the sample CSV files from data/ into sample_data.js as JavaScript
strings, so index.html can load them with a plain <script> tag. That works
when the page is opened by double-clicking (no web server, no network).

Run from the project folder after regenerating the data:

    python3 generate_sample_data.py
    python3 tools/make_sample_data_js.py
"""
import json
import os

HERE = os.path.dirname(os.path.abspath(__file__))
PROJECT = os.path.dirname(HERE)
DATA = os.path.join(PROJECT, "data")
OUTPUT = os.path.join(PROJECT, "sample_data.js")

# name used in JavaScript -> CSV file in data/
FILES = {
    "visits": "sample_visits_SYNTHETIC.csv",
    "staffing": "sample_staffing_SYNTHETIC.csv",
    "sites": "sample_sites_SYNTHETIC.csv",
    "waitlist": "sample_waitlist_SYNTHETIC.csv",
    "hourly_summary": "sample_hourly_summary_SYNTHETIC.csv",
}


def main():
    lines = [
        "/* sample_data.js: written by tools/make_sample_data_js.py. Do not edit by hand.",
        " * Synthetic data for a class demonstration. Not real patient or hospital data.",
        " * Each entry is the full text of one CSV file in data/. */",
        "var SAMPLE_DATA = {",
    ]
    entries = []
    for key, name in FILES.items():
        with open(os.path.join(DATA, name), encoding="utf-8") as f:
            text = f.read()
        # json.dumps gives a safely escaped JavaScript string literal
        entries.append("  %s: {\n    fileName: %s,\n    text: %s\n  }" % (
            key, json.dumps(name), json.dumps(text)))
    lines.append(",\n".join(entries))
    lines.append("};")
    lines.append('if (typeof module === "object" && module.exports) module.exports = SAMPLE_DATA;')
    with open(OUTPUT, "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(lines) + "\n")
    print("Wrote %s (%d bytes)" % (OUTPUT, os.path.getsize(OUTPUT)))


if __name__ == "__main__":
    main()

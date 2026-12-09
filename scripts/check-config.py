"""Check the public sample config against a candidate Basalt image's own parser and engine flag table.

This runs only inside the candidate image, with the venv python and /opt/basalt as the working directory, because the
parser it calls is the image's own serve/config.py. Usage: check-config.py SAMPLE ENGINE_BIN

It prints one JSON line {"status": ..., "reason": ..., ...} and exits 0 only for status "ok". A missing flag table is its
own failure: check_engine_flags() rejects nothing when it is given None.
"""
import contextlib
import io
import json
import sys


def finish(status, reason, **extra):
    print(json.dumps({"status": status, "reason": reason, **extra}))
    sys.exit(0 if status == "ok" else 1)


def check(sample, engine_bin):
    try:
        from serve.config import build_parser, check_engine_flags, engine_flags_of, load_config_file, model_settings
    except ImportError as error:
        finish("check-error", f"the image's serve.config no longer offers what this check calls: {error}")

    parser = build_parser()
    complaint = io.StringIO()
    try:
        with contextlib.redirect_stderr(complaint):
            config = load_config_file(sample, parser)
            # --max-running reaches the engine only through the server's own settings step, not the entries' words.
            settings = model_settings(parser, ["--config", sample])
    except ValueError as error:
        finish("sample-unparsable", f"{sample}: {error}")
    except SystemExit:  # argparse refused a server option's value and wrote why to stderr
        lines = complaint.getvalue().strip().splitlines()
        finish("sample-unparsable", f"{sample}: {lines[-1] if lines else 'the server option parser refused a value'}")

    try:
        known = engine_flags_of(engine_bin)
    except ValueError as error:
        finish("no-flag-table", str(error))
    if not known:
        finish("no-flag-table", f"{engine_bin} --list-flags did not give a flag table")

    rejected, words_seen = [], set()
    for index, (entry, setting) in enumerate(zip(config.models, settings)):
        for label, words in (("shared words", entry.shared_words), ("own words", entry.own_words),
                             ("settings words", setting[2])):
            words_seen.update(word for word in words if word.startswith("--"))
            try:
                check_engine_flags(words, known, f"models[{index}] {label}")
            except ValueError as error:
                rejected.append(str(error))
    if rejected:
        finish("key-rejected", "; ".join(dict.fromkeys(rejected)))
    if not words_seen:
        finish("sample-empty", f"{sample} gives the engine no flags, so it checks nothing")
    finish("ok", "accepted", flags_listed=len(known), flags_checked=len(words_seen), models=len(config.models))


if __name__ == "__main__":
    if len(sys.argv) != 3:
        finish("check-error", "usage: check-config.py SAMPLE ENGINE_BIN")
    try:
        check(sys.argv[1], sys.argv[2])
    except Exception as error:  # an unexpected failure must still stop the publication, with a reason
        finish("check-error", f"{type(error).__name__}: {error}")

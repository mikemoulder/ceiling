"""Plants one bug at a time in a copy of the mint desk and checks that a test notices.

Most of them would mint an order twice after a crash. Takes under a minute.
Usage: python3 scripts/planted_desk_bugs.py
"""
import os
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# name, correct code, planted code
BUGS = [
    (
        'a transaction on its way counts as lost',
        "      case 'undecided':\n",
        "      case 'undecided': if (order) return this.#save(without(order, 'attempt'));\n",
    ),
    (
        'sent again without being written down',
        '        await this.#save(order);\n        await this.#ceiling.resend',
        '        await this.#ceiling.resend',
    ),
    ('never sent again', '        await this.#ceiling.resend(attempt);\n', ''),
    (
        'what the network forgot counts as never sent',
        "      case 'forgotten':\n        return this.#save({ ...order, state: 'unclear', reason: `The network no longer tells what became",
        "      case 'forgotten':\n        if (order) return this.#save(without(order, 'attempt'));\n"
        "        return this.#save({ ...order, state: 'unclear', reason: `The network no longer tells what became",
    ),
    ('sent before it is written down', '      await this.#journal.save(current);\n', ''),
    ('no answer counts as a refusal', 'return outcome.undecided ? current : this.#failed(', 'return this.#failed('),
    ('says no while it may still run', 'if (now <= expiresAt) return this.#wait(', 'if (now < 0) return this.#wait('),
    (
        'an order somebody else carried out starts again',
        "case 'executed': return this.#save(without({ ...order, state: 'done', hash: ending.hash }, 'reason'));",
        "case 'executed': return this.#save({ ...order, state: 'waiting' });",
    ),
    ('small orders overtake a large one', 'if (ahead !== undefined) return', 'if (false) return'),
]


def caught(bug):
    name, correct, planted = bug
    with tempfile.TemporaryDirectory() as folder:
        copy = Path(folder)
        shutil.copytree(ROOT / 'src', copy / 'src')
        (copy / 'test').mkdir()
        for file in ['test/desk.test.ts', 'package.json', 'tsconfig.json']:
            shutil.copy(ROOT / file, copy / file)
        os.symlink(ROOT / 'node_modules', copy / 'node_modules')
        desk = copy / 'src/desk.ts'
        code = desk.read_text()
        assert code.count(correct) == 1, f'"{name}" no longer fits the code'
        desk.write_text(code.replace(correct, planted))
        test = ['node', '--import', 'tsx', '--test', 'test/desk.test.ts']
        noticed = subprocess.run(test, cwd=copy, capture_output=True).returncode != 0
    print(f"{'caught' if noticed else 'MISSED'}  {name}", flush=True)
    return noticed


with ThreadPoolExecutor(2) as pool:
    results = list(pool.map(caught, BUGS))
print(f'{sum(results)} of {len(BUGS)} caught')
sys.exit(0 if all(results) else 1)

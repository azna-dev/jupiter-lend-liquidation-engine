import re

DIGESTS = {
    "baseFixture": "",
    "extendedFixture": "",
    "streamScope": "",
}


def release_digest(name):
    value = DIGESTS[name]
    if not re.fullmatch(r"[0-9a-f]{64}", value):
        raise ValueError("Missing or invalid release digest for " + name)
    return value

"""Local Windows CPython policy. See playbook/stack/python-security.md."""
import sys

MINIMUM = (3, 12, 16)


def check(version=sys.version_info):
    if version[:2] != MINIMUM[:2] or version[:3] < MINIMUM or version[3] != "final":
        floor = ".".join(map(str, MINIMUM))
        raise SystemExit(f"Require stable Python {floor} or later in that minor series. Found {version} at {sys.executable}")


def runtime_id():
    """Compare local servers without disclosing their paths in the health response."""
    import hashlib
    from os.path import normcase, realpath

    fields = (normcase(realpath(__file__)), normcase(realpath(sys.executable)), sys.version)
    return hashlib.sha256("\0".join(fields).encode("utf-8")).hexdigest()


if __name__ == "__main__":
    check()
    if sys.argv[1:] == ["--runtime-id"]:
        print(runtime_id())

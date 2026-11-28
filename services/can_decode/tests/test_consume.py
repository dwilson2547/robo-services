import asyncio

from app import consume as c


class Message:
    def __init__(self, offset):
        self._offset = offset

    def offset(self):
        return self._offset


class Iggy:
    """Both the client and the consumer group; `stored` is where the group is."""

    def __init__(self, count, stored=-1, fail_sends=0):
        self.count, self.stored, self.fail_sends = count, stored, fail_sends
        self.log = []
        self.stop = asyncio.Event()

    async def iter_messages(self):
        yield Message(self.stored + 1)

    async def poll_messages(self, stream, topic, partition, strategy, count, auto_commit):
        start = self.stored + 1
        if start >= self.count:
            self.stop.set()
        return [Message(i) for i in range(start, min(start + 3, self.count))]

    async def send_messages(self, *, stream, topic, partitioning, messages):
        if self.fail_sends:
            self.fail_sends -= 1
            raise RuntimeError("down")
        self.log.append((topic, list(messages)))

    async def store_offset(self, offset, partition):
        self.stored = offset
        self.log.append(("commit", offset))


def run(iggy):
    async def handle(message):
        offset = message.offset()
        return None if offset == 4 else ("odd" if offset % 2 else "even", offset)

    committed = []

    async def go():
        iggy.stop = asyncio.Event()
        await c.consume(iggy, iggy, "s", "in", handle, iggy.stop, committed.append)

    asyncio.run(go())
    return committed


def test_one_request_per_topic_then_commit():
    iggy = Iggy(5, stored=-1)
    assert run(iggy) == [2, 4]
    assert iggy.log == [("even", [0, 2]), ("odd", [1]), ("commit", 2), ("odd", [3]), ("commit", 4)]


def test_resumes_after_the_stored_offset_and_commits_only_once_published(monkeypatch):
    async def no_sleep(_):
        pass

    monkeypatch.setattr(c.asyncio, "sleep", no_sleep)
    iggy = Iggy(3, stored=1, fail_sends=2)
    assert run(iggy) == [2]
    assert iggy.log == [("even", [2]), ("commit", 2)]

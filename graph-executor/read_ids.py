"""#1667 which questions are running here, and which may never start.

The board holds one of a few slots for every question it sends. When the connection breaks, it can't tell whether the
question is still being worked on, so it asks: close this id. The answer is one of three:

  'running'  the question is being worked on (the board keeps the slot, and asks again later)
  'closed'   it is over, or it never came; from now on a question with this id is refused, so it can't run later either
  'full'     nothing more can be written down here (the board keeps the slot)

start() and close() take the same lock, so an id is never both running and closed.

The closed list ends with the process. A question delivered late to a *new* process would run once beside the others. A
direct connection can't do that; a proxy between the board and the graph could.
"""
import re, threading

READ_ID = re.compile(r'[A-Za-z0-9-]{8,64}')


def valid(read_id):
    return bool(read_id) and READ_ID.fullmatch(read_id) is not None


class ReadIds:
    def __init__(self, max_closed=100_000):
        self._lock = threading.Lock()
        self._running = set()
        self._closed = set()
        self._max_closed = max_closed   # an id is never dropped to make room: that would let its question start after all

    def start(self, read_id):
        """True: go ahead (and call finish() when the work ends). False: this id is closed, or already running."""
        with self._lock:
            if read_id in self._closed or read_id in self._running:
                return False
            self._running.add(read_id)
            return True

    def finish(self, read_id):
        with self._lock:
            self._running.discard(read_id)

    def close(self, read_id):
        with self._lock:
            if read_id in self._running:
                return 'running'
            if read_id not in self._closed:
                if len(self._closed) >= self._max_closed:
                    return 'full'
                self._closed.add(read_id)
            return 'closed'

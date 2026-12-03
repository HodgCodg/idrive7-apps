"""Fragmented MP4 (YouTube's DASH formats) by byte range: where each fragment starts and at what time, so a scrub to T
sends the file's own header (ftyp + moov) and then YouTube's original bytes from the fragment holding T. Nothing is
decoded or re-encoded: the head unit gets the same bytes it would have got, minus the part before T.

  idx = index(read)                 read(offset, length) -> bytes   (a file, or HTTP Range requests)
  idx['init']                       (offset, length) of ftyp + moov
  frag_at(idx, seconds)             (byte offset, start seconds) of the fragment holding that time
"""
import struct


def boxes(buf, off=0):
    """top-level boxes in buf: (type, offset, size)"""
    out = []
    while off + 8 <= len(buf):
        size, typ = struct.unpack('>I4s', buf[off:off + 8])
        hdr = 8
        if size == 1:
            if off + 16 > len(buf):
                break
            size = struct.unpack('>Q', buf[off + 8:off + 16])[0]
            hdr = 16
        elif size == 0:
            size = len(buf) - off
        out.append((typ.decode('latin-1'), off, size, hdr))
        if size < hdr:
            break
        off += size
    return out


def parse_sidx(b, box_off, hdr):
    """sidx: timescale and the fragments it lists (byte offsets are from the end of the sidx box)"""
    p = hdr
    version = b[p]
    p += 4
    _ref_id, timescale = struct.unpack('>II', b[p:p + 8])
    p += 8
    if version == 0:
        ept, first = struct.unpack('>II', b[p:p + 8]); p += 8
    else:
        ept, first = struct.unpack('>QQ', b[p:p + 16]); p += 16
    p += 2
    count = struct.unpack('>H', b[p:p + 2])[0]
    p += 2
    frags, t, o = [], ept, first
    for _ in range(count):
        ref, dur, _sap = struct.unpack('>III', b[p:p + 12])
        p += 12
        size = ref & 0x7fffffff
        frags.append({'rel': o, 'size': size, 't': t / timescale, 'dur': dur / timescale})
        o += size
        t += dur
    return frags


def index(read, probe=64 * 1024):
    """read(offset, length) -> bytes. Finds ftyp + moov (init) and the sidx fragment list."""
    head = read(0, probe)
    bs = boxes(head)
    # moov may be larger than the probe: read more until sidx (or the first moof) is in view
    while bs and bs[-1][1] + bs[-1][2] > len(head) and bs[-1][0] in ('ftyp', 'moov', 'sidx', 'free') and len(head) < 8 << 20:
        head = read(0, bs[-1][1] + bs[-1][2] + 1024)
        bs = boxes(head)
    names = [b[0] for b in bs]
    if 'moov' not in names:
        raise ValueError('no moov in the first %d bytes (%s)' % (len(head), names))
    moov = bs[names.index('moov')]
    init = (0, moov[1] + moov[2])
    if 'sidx' not in names:
        raise ValueError('no sidx (not a fragmented DASH file): %s' % names)
    s = bs[names.index('sidx')]
    frags = parse_sidx(head[s[1]:s[1] + s[2]], s[1], s[3])
    end_of_sidx = s[1] + s[2]
    for f in frags:
        f['off'] = end_of_sidx + f['rel']
    return {'init': init, 'frags': frags, 'duration': frags[-1]['t'] + frags[-1]['dur'] if frags else 0}


def frag_at(idx, seconds):
    """the fragment holding `seconds` (the last one starting at or before it)"""
    best = idx['frags'][0]
    for f in idx['frags']:
        if f['t'] <= seconds + 1e-6:
            best = f
        else:
            break
    return best['off'], best['t']


def file_reader(path):
    def read(off, n):
        with open(path, 'rb') as f:
            f.seek(off)
            return f.read(n)
    return read


def http_reader(url, ua='Mozilla/5.0'):
    import urllib.request

    def read(off, n):
        req = urllib.request.Request(url, headers={'Range': 'bytes=%d-%d' % (off, off + n - 1), 'User-Agent': ua})
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.read()
    return read

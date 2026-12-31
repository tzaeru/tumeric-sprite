"""Minimal PNG encoder (8-bit RGBA) and decoder (non-interlaced, any bit depth/color type)."""
import hashlib
import struct
import zlib
from itertools import accumulate

SIGNATURE = b"\x89PNG\r\n\x1a\n"


def _chunk(kind, data):
    body = kind + data
    return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)


HASHED_TEXT = ("Specials",)  # text chunks that are content too (specials.py): image_hash covers them


def encode_rgba(width, height, rgba, text=None, hash_key=None):
    """PNG bytes for raw RGBA rows. `text` adds tEXt chunks (latin-1 keys and values); `hash_key` one
    more that holds image_hash() of the result."""
    if len(rgba) != width * height * 4:
        raise ValueError("RGBA data does not match the size")
    stride = width * 4
    raw = bytearray()
    for y in range(height):
        raw.append(0)  # filter: none
        raw += rgba[y * stride:(y + 1) * stride]
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw), 9)
    text = dict(text or {})
    if hash_key:
        text[hash_key] = _image_hash(ihdr, [idat], text)
    out = [SIGNATURE, _chunk(b"IHDR", ihdr)]
    for key, value in text.items():
        out.append(_chunk(b"tEXt", key.encode("latin-1") + b"\0" + str(value).encode("latin-1", "replace")))
    out.append(_chunk(b"IDAT", idat))
    out.append(_chunk(b"IEND", b""))
    return b"".join(out)


def _image_hash(ihdr, idat, text):
    h = hashlib.sha1(ihdr)
    for body in idat:
        h.update(body)
    for key in HASHED_TEXT:  # a PNG without them has the hash it always had
        if key in text:
            h.update(f"{key}\0{text[key]}".encode("latin-1", "replace"))
    return h.hexdigest()[:16]


def image_hash(data):
    """A short hash of the IHDR and IDAT chunks (and the HASHED_TEXT): it changes with the image but not
    with other text chunks."""
    chunks = list(_chunks(data))
    return _image_hash(b"".join(b for k, b in chunks if k == b"IHDR"), [b for k, b in chunks if k == b"IDAT"],
                       read_text(data))


def _chunks(data):
    if data[:8] != SIGNATURE:
        raise ValueError("not a PNG file")
    pos = 8
    while pos + 8 <= len(data):
        length, kind = struct.unpack_from(">I4s", data, pos)
        yield kind, data[pos + 8:pos + 8 + length]
        pos += 12 + length
        if kind == b"IEND":
            break


def read_text(data):
    """{key: value} from the tEXt chunks."""
    out = {}
    for kind, body in _chunks(data):
        if kind == b"tEXt" and b"\0" in body:
            k, v = body.split(b"\0", 1)
            out[k.decode("latin-1")] = v.decode("latin-1")
    return out


_AND255 = (255).__and__
_CHANNELS = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}  # color type -> samples per pixel
_DEPTHS = {0: (1, 2, 4, 8, 16), 2: (8, 16), 3: (1, 2, 4, 8), 4: (8, 16), 6: (8, 16)}  # color type -> legal bit depths


def _add_bytes(x, y, masks):
    """Byte-wise (x + y) & 255 of two equal-length byte strings, without a Python loop: add the low
    7 bits of every byte with one big-int addition (no carry can cross a byte), then put the top
    bits back with xor."""
    low, high = masks
    a, b = int.from_bytes(x, "little"), int.from_bytes(y, "little")
    return (((a & low) + (b & low)) ^ ((a ^ b) & high)).to_bytes(len(x), "little")


def _sub_row(line, bpp):
    """Undo filter 1 (Sub): each byte plus the reconstructed byte bpp to its left, i.e. a running
    sum per channel."""
    for c in range(bpp):
        line[c::bpp] = bytes(map(_AND255, accumulate(line[c::bpp])))


def _average_row(line, prev, bpp):
    for c in range(bpp):
        out, left = [], 0
        for r, up in zip(line[c::bpp], prev[c::bpp]):
            left = (r + ((left + up) >> 1)) & 255
            out.append(left)
        line[c::bpp] = bytes(out)


def _paeth_row(line, prev, bpp):
    for c in range(bpp):
        out, left, upleft = [], 0, 0
        for r, up in zip(line[c::bpp], prev[c::bpp]):
            # Paeth with a = left, b = up, c = upleft: p - a = b - c, p - b = a - c.
            pa, pb = up - upleft, left - upleft
            pc = abs(pa + pb)
            pa, pb = abs(pa), abs(pb)
            if pa <= pb and pa <= pc:
                left = (r + left) & 255
            elif pb <= pc:
                left = (r + up) & 255
            else:
                left = (r + upleft) & 255
            out.append(left)
            upleft = up
        line[c::bpp] = bytes(out)


def _unfilter(raw, height, bpp, row_bytes):
    if len(raw) < height * (row_bytes + 1):
        raise ValueError("PNG image data is truncated")
    out = bytearray(height * row_bytes)
    zero = bytes(row_bytes)
    prev = zero
    masks = (int.from_bytes(b"\x7f" * row_bytes, "little"), int.from_bytes(b"\x80" * row_bytes, "little"))
    pos = 0
    for y in range(height):
        ftype = raw[pos]
        line = bytearray(raw[pos + 1:pos + 1 + row_bytes])
        pos += 1 + row_bytes
        if ftype == 4 and prev is zero:
            ftype = 1  # with nothing above, Paeth always predicts from the left
        if ftype == 1:
            _sub_row(line, bpp)
        elif ftype == 2:
            line = bytearray(_add_bytes(line, prev, masks))
        elif ftype == 3:
            _average_row(line, prev, bpp)
        elif ftype == 4:
            _paeth_row(line, prev, bpp)
        elif ftype != 0:
            raise ValueError(f"bad PNG filter type {ftype}")
        out[y * row_bytes:(y + 1) * row_bytes] = line
        prev = line
    return out


def read_header(data):
    """(width, height) from the IHDR chunk without decoding anything else."""
    for kind, body in _chunks(data):
        if kind == b"IHDR" and len(body) == 13:
            return struct.unpack(">II", body[:8])
        break
    raise ValueError("PNG has no IHDR")


def _keyed(rows, n, channels, depth, key):
    """Indices of the pixels (8 or 16 bits per sample) that equal the tRNS color key, which has
    two bytes per sample at either depth."""
    key = bytes(key[1::2] if depth == 8 else key)
    size = len(key)
    return [i for i in range(n) if rows[i * size:(i + 1) * size] == key]


def decode(data):
    """(width, height, rgba bytes) for any non-interlaced PNG."""
    ihdr, idat, plte, trns = None, [], None, None
    for kind, body in _chunks(data):
        if kind == b"IHDR":
            if len(body) != 13:
                raise ValueError("PNG has a damaged IHDR")
            ihdr = struct.unpack(">IIBBBBB", body)
        elif kind == b"IDAT":
            idat.append(body)
        elif kind == b"PLTE":
            plte = body
        elif kind == b"tRNS":
            trns = body
    if ihdr is None:
        raise ValueError("PNG has no IHDR")
    width, height, depth, ctype, _, _, interlace = ihdr
    if interlace:
        raise ValueError("interlaced PNGs are not supported")
    if depth not in _DEPTHS.get(ctype, ()) or not width or not height:
        raise ValueError(f"unsupported PNG ({width}x{height}, color type {ctype}, bit depth {depth})")
    channels = _CHANNELS[ctype]
    bits = depth * channels
    bpp = max(1, bits // 8)
    row_bytes = (width * bits + 7) // 8
    expected = height * (row_bytes + 1)
    try:  # never inflate more than the image needs: a tiny zlib stream can hold gigabytes
        raw = zlib.decompressobj().decompress(b"".join(idat), expected)
    except zlib.error as e:
        raise ValueError(f"PNG image data is damaged ({e})") from None
    rows = _unfilter(raw, height, bpp, row_bytes)

    # Unpack every sample to an int per channel.
    if depth == 8:
        samples = rows
    elif depth == 16:
        samples = rows[0::2]
    else:
        per = 8 // depth
        mask = (1 << depth) - 1
        samples = bytearray()
        for y in range(height):
            line = rows[y * row_bytes:(y + 1) * row_bytes]
            vals = [(byte >> (8 - depth * (k + 1))) & mask for byte in line for k in range(per)]
            samples += bytes(vals[:width])
        if ctype == 0:  # scale low-bit gray to 0-255
            scale = 255 // mask
            samples = bytearray(v * scale for v in samples)

    out = bytearray(width * height * 4)
    n = width * height
    if ctype == 6:
        out[:] = samples[:n * 4]
    elif ctype == 2:
        for c in range(3):
            out[c::4] = samples[c:n * 3:3]
        out[3::4] = b"\xff" * n
        if trns and len(trns) >= 6:
            for i in _keyed(rows, n, 3, depth, trns[:6]):
                out[i * 4 + 3] = 0
    elif ctype == 0 or ctype == 4:
        gray = samples[0:n * channels:channels]
        for c in range(3):
            out[c::4] = gray
        if ctype == 4:
            out[3::4] = samples[1:n * 2:2]
        else:
            out[3::4] = b"\xff" * n
            if trns and len(trns) >= 2:
                if depth >= 8:
                    keyed = _keyed(rows, n, 1, depth, trns[:2])
                else:
                    key = trns[1] * (255 // ((1 << depth) - 1))
                    keyed = [i for i in range(n) if out[i * 4] == key]
                for i in keyed:
                    out[i * 4 + 3] = 0
    else:  # indexed
        if plte is None:
            raise ValueError("indexed PNG has no PLTE")
        lut = bytearray(256 * 4)
        for i in range(len(plte) // 3):
            lut[i * 4:i * 4 + 3] = plte[i * 3:i * 3 + 3]
            lut[i * 4 + 3] = trns[i] if trns and i < len(trns) else 255
        indices = bytes(samples[:n])
        for c in range(4):
            out[c::4] = indices.translate(lut[c::4])
    return width, height, bytes(out)

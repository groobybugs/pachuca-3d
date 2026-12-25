#!/usr/bin/env python3
"""Compact PMTiles v3 vector archive checker (header+metadata sanity only)."""
import argparse, gzip, json, struct, sys
MAGIC, HLEN, MAX_ROOT = b"PMTiles", 127, 16384

class Err(Exception): pass
def bad(m): raise Err(m)
def u64(b,o): return struct.unpack_from("<Q",b,o)[0]
def i32(b,o): return struct.unpack_from("<i",b,o)[0]

def parse_header(d):
    if len(d) < HLEN: bad(f"file too small for header: {len(d)} < {HLEN}")
    if d[:7] != MAGIC: bad(f"bad magic: {d[:7]!r}")
    if d[7] != 3: bad(f"unsupported version: {d[7]} (expected 3)")
    return {"ro":u64(d,8),"rl":u64(d,16),"mo":u64(d,24),"ml":u64(d,32),"lo":u64(d,40),"ll":u64(d,48),
            "to":u64(d,56),"tl":u64(d,64),"addr":u64(d,72),"ent":u64(d,80),"cont":u64(d,88),
            "cl":d[96],"ic":d[97],"tc":d[98],"tt":d[99],"z0":d[100],"z1":d[101],
            "minlon":i32(d,102),"minlat":i32(d,106),"maxlon":i32(d,110),"maxlat":i32(d,114)}

def check_bounds(name,o,l,size):
    if o < 0 or l < 0 or o+l < o: bad(f"{name}: invalid offset/length")
    if o+l > size: bad(f"{name}: out of bounds (offset={o} length={l} file={size})")

def check_header(h,size):
    for n in ("r","m","l","t"): check_bounds(n, h[n+"o"], h[n+"l"], size)
    if h["rl"]==0 or h["ml"]==0 or h["tl"]==0: bad("root/metadata/tile length must be nonzero")
    if any(h[n+"l"] and h[n+"o"] < HLEN for n in "rmlt"): bad("section overlaps header")
    if h["ro"]+h["rl"] > MAX_ROOT: bad("root directory not within first 16384 bytes")
    items=[(h[n+"o"],h[n+"o"]+h[n+"l"],n) for n in ("r","m","l","t") if h[n+"l"]>0] # zero lengths accounted for
    items.sort()
    for i in range(1,len(items)):
        if items[i][0] < items[i-1][1]: bad(f"overlapping sections: {items[i-1][2]} and {items[i][2]}")
    if h["ic"] not in (1,2): bad(f"internal compression must be 1(none) or 2(gzip), got {h['ic']}")
    if h["tt"] != 1: bad(f"tile_type must be MVT (1), got {h['tt']}") # v3 MVT is strictly 1
    if h["z0"]>h["z1"] or h["z1"]>32: bad(f"sensible zoom bounds required ({h['z0']}-{h['z1']})")
    if not (-1800000000<=h["minlon"]<=h["maxlon"]<=1800000000): bad("invalid longitude bounds")
    if not (-900000000<=h["minlat"]<=h["maxlat"]<=900000000): bad("invalid latitude bounds")
    if h["addr"]==0 or h["ent"]==0 or h["cont"]==0: bad("header tile counts must be nonzero")

def check_metadata(d,h):
    raw = d[h["mo"]:h["mo"]+h["ml"]]
    try: body = gzip.decompress(raw) if h["ic"]==2 else raw
    except Exception as e: bad(f"metadata decompression failed: {e}")
    try: meta = json.loads(body.decode("utf-8"))
    except Exception as e: bad(f"malformed metadata JSON: {e}")
    if not isinstance(meta, dict): bad("metadata must be a JSON object")
    layers = meta.get("vector_layers")
    if not isinstance(layers, list): bad("metadata.vector_layers must be a list")
    if not any(isinstance(x,dict) and x.get("id")=="buildings" for x in layers):
        bad("vector_layers does not include buildings")

def check_archive(d):
    h=parse_header(d); check_header(h,len(d)); check_metadata(d,h); return h

def make_archive(*,ttype=1,icomp=1,meta=None,tile_off=None,tile_len=None,trunc=None,meta_raw=None):
    payload=b"\x1a\x00"
    mobj={"vector_layers":[{"id":"buildings","fields":{}}]} if meta is None else meta
    mbytes = meta_raw if meta_raw is not None else json.dumps(mobj,separators=(",",":")).encode()
    if icomp==2 and meta_raw is None: mbytes=gzip.compress(mbytes)
    root=b"R"; ro=HLEN; mo=ro+len(root); lo=mo+len(mbytes); to=lo if tile_off is None else tile_off
    tl=len(payload) if tile_len is None else tile_len
    h=bytearray(HLEN); h[0:7]=MAGIC; h[7]=3
    for off,val in [(8,ro),(16,len(root)),(24,mo),(32,len(mbytes)),(40,lo),(48,0),(56,to),(64,tl),(72,1),(80,1),(88,1)]:
        struct.pack_into("<Q",h,off,val)
    h[96]=1; h[97]=icomp; h[98]=1; h[99]=ttype; h[100]=0; h[101]=0
    struct.pack_into("<i",h,102,-1800000000); struct.pack_into("<i",h,106,-850000000)
    struct.pack_into("<i",h,110, 1800000000); struct.pack_into("<i",h,114, 850000000)
    data=bytes(h)+root+mbytes+payload
    return data[:trunc] if trunc is not None else data

def self_test():
    cases=[
        ("valid_plain", make_archive(icomp=1), True, ""),
        ("valid_gzip",  make_archive(icomp=2), True, ""),
        ("truncated",   make_archive(trunc=100), False, "too small"),
        ("bad_offsets", make_archive(tile_off=999999,tile_len=10), False, "out of bounds"),
        ("wrong_layer", make_archive(meta={"vector_layers":[{"id":"roads"}]}), False, "buildings"),
        ("bad_type6_rejected", make_archive(ttype=6), False, "MVT (1)"),
        ("malformed_metadata", make_archive(meta_raw=b"{not json"), False, "malformed metadata"),
        ("bad_compression_flag", make_archive(icomp=0), False, "internal compression"),
    ]
    ok=True
    count=0
    for name,data,should_pass,needle in cases:
        try:
            check_archive(data); passed,msg = should_pass,"ok"
        except Exception as e:
            passed,msg = ((not should_pass) and needle.lower() in str(e).lower()), str(e)
        print(f"{'PASS' if passed else 'FAIL'} {name}: {msg}")
        count += int(passed)
        ok = ok and passed
    print(f"self-test: {'PASS' if ok else 'FAIL'} ({count}/{len(cases)})")
    return 0 if ok else 1

def main(argv):
    ap=argparse.ArgumentParser(description="Check PMTiles v3 vector archive (header+metadata sanity).")
    ap.add_argument("path", nargs="?"); ap.add_argument("--self-test", action="store_true")
    args=ap.parse_args(argv)
    if args.self_test: return self_test()
    if not args.path: ap.error("path is required unless --self-test is used")
    try:
        with open(args.path,"rb") as f: data=f.read()
    except Exception as e: print(f"ERROR: cannot read file: {e}", file=sys.stderr); return 2
    try:
        check_archive(data)
    except Exception as e: print(f"INVALID: {e}", file=sys.stderr); return 1
    print("OK: PMTiles v3 vector header+metadata look valid"); return 0

if __name__=="__main__": sys.exit(main(sys.argv[1:]))

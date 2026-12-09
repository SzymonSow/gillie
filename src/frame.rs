use std::io::{self, Read, Write};

use base64::Engine;
use base64::engine::general_purpose::STANDARD;

use crate::proto::Msg;

pub const MAX_FRAME: usize = 64 << 20;
pub const FIREFOX_MAX: usize = 1 << 20;
pub const CHUNK_THRESHOLD: usize = 1_000_000;
pub const CHUNK_SLICE: usize = 600_000;

// Ok(None) only on a clean EOF between frames, so the host can tell a closed port from a torn frame.
pub fn read_frame(r: &mut impl Read) -> io::Result<Option<Vec<u8>>> {
    let mut hdr = [0u8; 4];
    let mut got = 0;
    while got < 4 {
        match r.read(&mut hdr[got..]) {
            Ok(0) if got == 0 => return Ok(None),
            Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
            Ok(n) => got += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    let len = u32::from_ne_bytes(hdr) as usize;
    if len > MAX_FRAME {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("frame length {len} exceeds {MAX_FRAME}"),
        ));
    }
    // Grow as bytes arrive, so a corrupt length on a short stream never allocates 64 MiB.
    let mut buf = Vec::new();
    r.take(len as u64).read_to_end(&mut buf)?;
    if buf.len() != len {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    Ok(Some(buf))
}

pub fn write_frame(w: &mut impl Write, payload: &[u8]) -> io::Result<()> {
    if payload.len() > MAX_FRAME {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("frame length {} exceeds {MAX_FRAME}", payload.len()),
        ));
    }
    w.write_all(&(payload.len() as u32).to_ne_bytes())?;
    w.write_all(payload)?;
    w.flush()
}

pub fn split_for_browser(payload: &[u8], cid: u64) -> Vec<Vec<u8>> {
    if payload.len() <= CHUNK_THRESHOLD {
        return vec![payload.to_vec()];
    }
    let total = payload.len().div_ceil(CHUNK_SLICE) as u32;
    payload
        .chunks(CHUNK_SLICE)
        .enumerate()
        .map(|(seq, slice)| {
            let m = Msg::Chunk {
                cid,
                seq: seq as u32,
                total,
                b64: STANDARD.encode(slice),
            };
            serde_json::to_vec(&m).expect("chunk serializes")
        })
        .collect()
}

pub fn write_to_browser(w: &mut impl Write, payload: &[u8], cid: u64) -> io::Result<()> {
    for f in split_for_browser(payload, cid) {
        write_frame(w, &f)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn framed(payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        write_frame(&mut out, payload).unwrap();
        out
    }

    fn join(frames: &[Vec<u8>]) -> Vec<u8> {
        let mut out = Vec::new();
        for (i, f) in frames.iter().enumerate() {
            match serde_json::from_slice(f).unwrap() {
                Msg::Chunk {
                    seq,
                    total,
                    b64,
                    cid,
                } => {
                    assert_eq!((seq as usize, total as usize, cid), (i, frames.len(), 9));
                    out.extend(STANDARD.decode(b64).unwrap());
                }
                m => panic!("not a chunk: {m:?}"),
            }
        }
        out
    }

    struct OneByte<'a>(&'a [u8]);
    impl Read for OneByte<'_> {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let Some((&b, rest)) = self.0.split_first() else {
                return Ok(0);
            };
            if buf.is_empty() {
                return Ok(0);
            }
            buf[0] = b;
            self.0 = rest;
            Ok(1)
        }
    }

    #[test]
    fn round_trip_several_frames() {
        let mut wire = Vec::new();
        for p in [&b"{}"[..], b"", "{\"t\":\"zażółć\"}".as_bytes()] {
            write_frame(&mut wire, p).unwrap();
        }
        let mut r = Cursor::new(wire);
        assert_eq!(read_frame(&mut r).unwrap().unwrap(), b"{}");
        assert_eq!(read_frame(&mut r).unwrap().unwrap(), b"");
        assert_eq!(
            read_frame(&mut r).unwrap().unwrap(),
            "{\"t\":\"zażółć\"}".as_bytes()
        );
        assert!(read_frame(&mut r).unwrap().is_none());
    }

    #[test]
    fn header_is_native_endian_u32() {
        let wire = framed(b"hello");
        assert_eq!(&wire[..4], &5u32.to_ne_bytes());
        #[cfg(target_endian = "little")]
        assert_eq!(&wire[..4], &[5, 0, 0, 0]);
        let mut big = 0x0102_0304u32.to_ne_bytes().to_vec();
        big.extend(vec![b'x'; 0x0102_0304]);
        assert_eq!(
            read_frame(&mut Cursor::new(big)).unwrap().unwrap().len(),
            0x0102_0304
        );
    }

    #[test]
    fn frame_split_across_reads() {
        let wire = framed(b"{\"a\":1}");
        assert_eq!(
            read_frame(&mut OneByte(&wire)).unwrap().unwrap(),
            b"{\"a\":1}"
        );
    }

    #[test]
    fn eof_mid_frame_is_error() {
        let wire = framed(b"{\"a\":1}");
        for cut in [1, 3, 4 + 3] {
            let e = read_frame(&mut Cursor::new(&wire[..cut])).unwrap_err();
            assert_eq!(e.kind(), io::ErrorKind::UnexpectedEof, "cut at {cut}");
        }
    }

    #[test]
    fn oversize_length_rejected_without_reading_body() {
        let mut wire = ((MAX_FRAME + 1) as u32).to_ne_bytes().to_vec();
        wire.extend(b"junk");
        let e = read_frame(&mut Cursor::new(wire)).unwrap_err();
        assert_eq!(e.kind(), io::ErrorKind::InvalidData);
        let e = read_frame(&mut Cursor::new(u32::MAX.to_ne_bytes())).unwrap_err();
        assert_eq!(e.kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn max_size_frame_accepted_and_bigger_write_refused() {
        let p = vec![b'a'; MAX_FRAME];
        assert_eq!(
            read_frame(&mut Cursor::new(framed(&p)))
                .unwrap()
                .unwrap()
                .len(),
            MAX_FRAME
        );
        let e = write_frame(&mut Vec::new(), &vec![0; MAX_FRAME + 1]).unwrap_err();
        assert_eq!(e.kind(), io::ErrorKind::InvalidInput);
    }

    #[test]
    fn chunking_boundaries() {
        let mb = CHUNK_THRESHOLD;
        for (len, frames) in [
            (0, 1),
            (1, 1),
            (mb - 1, 1),
            (mb, 1),
            (mb + 1, 2),
            (3 * mb, 5),
            (10 * mb, 17),
            (2 * CHUNK_SLICE, 2),
            (2 * CHUNK_SLICE + 1, 3),
        ] {
            // Multibyte UTF-8 so slices land mid-character.
            let p: Vec<u8> = "ąb€".bytes().cycle().take(len).collect();
            let out = split_for_browser(&p, 9);
            assert_eq!(out.len(), frames, "len {len}");
            assert!(out.iter().all(|f| f.len() + 4 <= FIREFOX_MAX), "len {len}");
            if frames == 1 {
                assert_eq!(out[0], p);
            } else {
                assert_eq!(join(&out), p, "len {len}");
            }
        }
    }

    #[test]
    fn write_to_browser_frames_every_chunk() {
        let p = vec![b'z'; CHUNK_THRESHOLD + 1];
        let mut wire = Vec::new();
        write_to_browser(&mut wire, &p, 9).unwrap();
        let mut r = Cursor::new(wire);
        let mut frames = Vec::new();
        while let Some(f) = read_frame(&mut r).unwrap() {
            frames.push(f);
        }
        assert_eq!(join(&frames), p);
    }

    #[test]
    fn malformed_json_is_still_a_frame() {
        let got = read_frame(&mut Cursor::new(framed(b"{not json")))
            .unwrap()
            .unwrap();
        assert!(serde_json::from_slice::<Msg>(&got).is_err());
    }
}

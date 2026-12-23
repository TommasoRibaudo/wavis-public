#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!("native_share_viewer is only available on Linux");
    std::process::exit(1);
}

#[cfg(target_os = "linux")]
#[allow(dead_code)] // the pacing and fitting helpers are for the other users
#[path = "../frame_ops.rs"]
mod frame_ops;

#[cfg(target_os = "linux")]
use std::cell::RefCell;
#[cfg(target_os = "linux")]
use std::io::{Read, Write};
#[cfg(target_os = "linux")]
use std::net::TcpStream;
#[cfg(target_os = "linux")]
use std::rc::Rc;
#[cfg(target_os = "linux")]
use std::sync::mpsc;
#[cfg(target_os = "linux")]
use std::time::Duration;

#[cfg(target_os = "linux")]
use gdk_pixbuf::PixbufLoader;
#[cfg(target_os = "linux")]
use gtk::cairo;
#[cfg(target_os = "linux")]
use gtk::prelude::*;

#[cfg(target_os = "linux")]
fn main() {
    let mut args = std::env::args().skip(1);
    let Some(url) = args.next() else {
        eprintln!("native_share_viewer: missing stream URL");
        std::process::exit(2);
    };
    let title = args
        .next()
        .unwrap_or_else(|| "Wavis screen share".to_string());

    gtk::init().expect("native_share_viewer: GTK init failed");

    let window = gtk::Window::new(gtk::WindowType::Toplevel);
    window.set_title(&title);
    window.set_default_size(960, 540);
    window.set_resizable(true);

    let latest_frame: Rc<RefCell<Option<RgbaFrame>>> = Rc::new(RefCell::new(None));
    let drawing_area = gtk::DrawingArea::new();
    drawing_area.set_hexpand(true);
    drawing_area.set_vexpand(true);
    window.add(&drawing_area);

    {
        let latest_frame = Rc::clone(&latest_frame);
        drawing_area.connect_draw(move |area, cr| {
            let allocation = area.allocation();
            let area_w = f64::from(allocation.width()).max(1.0);
            let area_h = f64::from(allocation.height()).max(1.0);

            cr.set_source_rgb(0.11, 0.13, 0.16);
            let _ = cr.paint();

            let latest_frame = latest_frame.borrow();
            let Some(frame) = latest_frame.as_ref() else {
                return false.into();
            };
            let frame_w = f64::from(frame.width).max(1.0);
            let frame_h = f64::from(frame.height).max(1.0);
            let scale = (area_w / frame_w).min(area_h / frame_h);

            // Scale to exact device pixels ourselves so Cairo only has to copy:
            // its own scaling takes up to 40 ms per 1440p frame.
            let device_scale = f64::from(area.scale_factor());
            let draw_w = ((frame_w * scale * device_scale).round() as usize).max(1);
            let draw_h = ((frame_h * scale * device_scale).round() as usize).max(1);
            let Some(surface) = frame.to_surface(draw_w, draw_h) else {
                return false.into();
            };
            surface.set_device_scale(device_scale, device_scale);

            // Whole device pixels, or Cairo would resample after all.
            let offset = |area: f64, drawn: usize| {
                ((area * device_scale - drawn as f64) / 2.0).floor() / device_scale
            };
            let _ = cr.set_source_surface(&surface, offset(area_w, draw_w), offset(area_h, draw_h));
            let _ = cr.paint();
            false.into()
        });
    }
    window.show_all();
    window.connect_destroy(|_| {
        gtk::main_quit();
    });

    let (tx, rx) = mpsc::channel::<ViewerFrame>();
    std::thread::Builder::new()
        .name("native-share-viewer-stream".into())
        .spawn(move || {
            if let Err(err) = stream_frames(&url, tx) {
                eprintln!("native_share_viewer: stream ended: {err}");
            }
        })
        .expect("native_share_viewer: failed to spawn stream thread");

    gtk::glib::timeout_add_local(Duration::from_millis(1), move || {
        let mut latest = None;
        while let Ok(bytes) = rx.try_recv() {
            latest = Some(bytes);
        }
        if let Some(frame) = latest {
            if let Some(frame) = frame.into_rgba() {
                *latest_frame.borrow_mut() = Some(frame);
                drawing_area.queue_draw();
            }
        }
        gtk::glib::ControlFlow::Continue
    });

    gtk::main();
}

#[cfg(target_os = "linux")]
struct ViewerFrame {
    width: u32,
    height: u32,
    data: ViewerFrameData,
}

#[cfg(target_os = "linux")]
enum ViewerFrameData {
    Jpeg(Vec<u8>),
    Rgba(Vec<u8>),
}

/// An RGBA frame; rows start `stride` bytes apart.
#[cfg(target_os = "linux")]
struct RgbaFrame {
    width: u32,
    height: u32,
    stride: usize,
    data: Vec<u8>,
}

#[cfg(target_os = "linux")]
impl RgbaFrame {
    /// Convert to a Cairo surface of `width`x`height` pixels.
    fn to_surface(&self, width: usize, height: usize) -> Option<cairo::ImageSurface> {
        // Cairo's RGB24 is B,G,R,x in memory on little-endian machines.
        let bgrx = frame_ops::convert_scale(
            &self.data,
            (self.width as usize, self.height as usize),
            self.stride,
            (width, height),
            true,
        )?;
        cairo::ImageSurface::create_for_data(
            bgrx,
            cairo::Format::Rgb24,
            width as i32,
            height as i32,
            width as i32 * 4,
        )
        .ok()
    }
}

#[cfg(target_os = "linux")]
impl ViewerFrame {
    fn into_rgba(self) -> Option<RgbaFrame> {
        match self.data {
            ViewerFrameData::Jpeg(bytes) => decode_jpeg(&bytes),
            ViewerFrameData::Rgba(data) => Some(RgbaFrame {
                width: self.width,
                height: self.height,
                stride: self.width as usize * 4,
                data,
            }),
        }
    }
}

#[cfg(target_os = "linux")]
fn stream_frames(url: &str, tx: mpsc::Sender<ViewerFrame>) -> Result<(), String> {
    let parsed = parse_local_url(url)?;
    let mut stream = TcpStream::connect(("127.0.0.1", parsed.port))
        .map_err(|e| format!("connect failed: {e}"))?;
    stream
        .set_read_timeout(Some(Duration::from_secs(15)))
        .map_err(|e| format!("set_read_timeout failed: {e}"))?;

    let request = format!(
        "GET {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
        parsed.target, parsed.port
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|e| format!("request write failed: {e}"))?;

    let mut buffer = Vec::<u8>::with_capacity(512 * 1024);
    read_until_headers(&mut stream, &mut buffer)?;
    if parsed.raw {
        loop {
            let frame = read_raw_frame(&mut stream, &mut buffer)?;
            if tx.send(frame).is_err() {
                return Ok(());
            }
        }
    }
    loop {
        let frame = ViewerFrame {
            width: 0,
            height: 0,
            data: ViewerFrameData::Jpeg(read_multipart_frame(&mut stream, &mut buffer)?),
        };
        if tx.send(frame).is_err() {
            return Ok(());
        }
    }
}

#[cfg(target_os = "linux")]
struct ParsedUrl {
    port: u16,
    target: String,
    raw: bool,
}

#[cfg(target_os = "linux")]
fn parse_local_url(url: &str) -> Result<ParsedUrl, String> {
    let rest = url
        .strip_prefix("http://127.0.0.1:")
        .ok_or_else(|| "only local 127.0.0.1 URLs are supported".to_string())?;
    let (port_str, target) = rest
        .split_once('/')
        .ok_or_else(|| "URL missing path".to_string())?;
    let port = port_str
        .parse::<u16>()
        .map_err(|e| format!("invalid port: {e}"))?;
    Ok(ParsedUrl {
        port,
        raw: target.contains("format=raw"),
        target: format!("/{target}"),
    })
}

#[cfg(target_os = "linux")]
fn read_raw_frame(stream: &mut TcpStream, buffer: &mut Vec<u8>) -> Result<ViewerFrame, String> {
    while buffer.len() < 20 {
        read_more(stream, buffer)?;
    }
    let width = u32::from_le_bytes([buffer[0], buffer[1], buffer[2], buffer[3]]);
    let height = u32::from_le_bytes([buffer[4], buffer[5], buffer[6], buffer[7]]);
    let _seq = u64::from_le_bytes([
        buffer[8], buffer[9], buffer[10], buffer[11], buffer[12], buffer[13], buffer[14],
        buffer[15],
    ]);
    let len = u32::from_le_bytes([buffer[16], buffer[17], buffer[18], buffer[19]]) as usize;
    buffer.drain(..20);

    let expected_len = width as usize * height as usize * 4;
    if width == 0 || height == 0 || len != expected_len || len > 100_000_000 {
        return Err(format!(
            "invalid raw frame header: {width}x{height} len={len}"
        ));
    }

    // Read the rest straight into the frame instead of through `buffer`.
    let mut data = vec![0u8; len];
    let buffered = buffer.len().min(len);
    data[..buffered].copy_from_slice(&buffer[..buffered]);
    buffer.drain(..buffered);
    stream
        .read_exact(&mut data[buffered..])
        .map_err(|e| format!("read failed: {e}"))?;

    Ok(ViewerFrame {
        width,
        height,
        data: ViewerFrameData::Rgba(data),
    })
}

#[cfg(target_os = "linux")]
fn read_until_headers(stream: &mut TcpStream, buffer: &mut Vec<u8>) -> Result<(), String> {
    loop {
        if let Some(end) = find_header_end(buffer) {
            buffer.drain(..end + 4);
            return Ok(());
        }
        read_more(stream, buffer)?;
    }
}

#[cfg(target_os = "linux")]
fn read_multipart_frame(stream: &mut TcpStream, buffer: &mut Vec<u8>) -> Result<Vec<u8>, String> {
    loop {
        if let Some(boundary) = find_bytes(buffer, b"--wavisframe") {
            buffer.drain(..boundary + "--wavisframe".len());
            break;
        }
        read_more(stream, buffer)?;
    }

    let header_end = loop {
        if let Some(end) = find_header_end(buffer) {
            break end;
        }
        read_more(stream, buffer)?;
    };

    let headers = String::from_utf8_lossy(&buffer[..header_end]);
    let content_len = headers
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            if name.eq_ignore_ascii_case("content-length") {
                value.trim().parse::<usize>().ok()
            } else {
                None
            }
        })
        .ok_or_else(|| "multipart frame missing content-length".to_string())?;

    buffer.drain(..header_end + 4);
    while buffer.len() < content_len + 2 {
        read_more(stream, buffer)?;
    }
    let frame = buffer.drain(..content_len).collect::<Vec<_>>();
    if buffer.starts_with(b"\r\n") {
        buffer.drain(..2);
    }
    Ok(frame)
}

#[cfg(target_os = "linux")]
fn read_more(stream: &mut TcpStream, buffer: &mut Vec<u8>) -> Result<(), String> {
    let mut chunk = [0u8; 64 * 1024];
    let read = stream
        .read(&mut chunk)
        .map_err(|e| format!("read failed: {e}"))?;
    if read == 0 {
        return Err("stream closed".to_string());
    }
    buffer.extend_from_slice(&chunk[..read]);
    Ok(())
}

#[cfg(target_os = "linux")]
fn find_header_end(bytes: &[u8]) -> Option<usize> {
    find_bytes(bytes, b"\r\n\r\n")
}

#[cfg(target_os = "linux")]
fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

#[cfg(target_os = "linux")]
fn decode_jpeg(bytes: &[u8]) -> Option<RgbaFrame> {
    let loader = PixbufLoader::new();
    loader.write(bytes).ok()?;
    loader.close().ok()?;
    let pixbuf = loader.pixbuf()?.add_alpha(false, 0, 0, 0).ok()?;
    Some(RgbaFrame {
        width: pixbuf.width() as u32,
        height: pixbuf.height() as u32,
        stride: pixbuf.rowstride() as usize,
        data: pixbuf.read_pixel_bytes().to_vec(),
    })
}

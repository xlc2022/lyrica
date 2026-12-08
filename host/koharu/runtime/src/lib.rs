//! Gets Headless Koharu ready to run models: libtorch from the image, the GPU CUDA
//! names first (else the CPU), and model files from the read-only models
//! folder, each checked against its pinned SHA-256. Nothing here downloads.
//!
//! Adapted from Koharu's koharu-runtime (MIT OR Apache-2.0); the public items
//! the kept crates use keep their names and meaning.

mod cuda;
mod models;

use std::{
    mem::forget,
    path::{Path, PathBuf},
    sync::OnceLock,
};

use anyhow::{Context, Result, ensure};
use parking_lot::{FairMutex, FairMutexGuard};
use serde::Serialize;
use tokio::sync::OnceCell;

pub use models::Repository;

/// The API a device computes through. Headless Koharu builds only CUDA and the CPU;
/// the other variants stay so the kept crates' matches compile.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Serialize, strum::IntoStaticStr)]
#[strum(serialize_all = "lowercase")]
pub enum Backend {
    Cpu,
    /// The compute capability, such as 86 for 8.6.
    Cuda { compute_capability: u32 },
    #[strum(serialize = "hip")]
    Rocm { target: &'static str },
    Metal,
    Vulkan,
}

/// The device models run on.
#[derive(Clone, Debug, Eq, Hash, PartialEq, Serialize)]
pub struct Device {
    /// `CUDA<index>` or `CPU`.
    pub name: String,
    /// Its index as CUDA counts devices; 0 for the CPU.
    pub index: usize,
    /// The driver's name for it, such as `NVIDIA GeForce RTX 3090`.
    pub description: String,
    pub backend: Backend,
    /// Whether it shares the system's memory.
    pub integrated: bool,
}

/// A device's memory, in bytes.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
pub struct Memory {
    pub free: u64,
    pub total: u64,
}

impl Device {
    /// The device's free and total memory now, from the CUDA driver; zeros
    /// for the CPU, which only a load failure's message reads.
    #[must_use]
    pub fn memory(&self) -> Memory {
        match self.backend {
            Backend::Cuda { .. } => cuda::memory(self.index).unwrap_or(Memory { free: 0, total: 0 }),
            _ => Memory { free: 0, total: 0 },
        }
    }
}

/// Where libtorch's libraries and the shim are: `/opt/koharu/torch` in the
/// image, or `KOHARU_TORCH` for a build outside it.
fn torch_folder() -> PathBuf {
    std::env::var_os("KOHARU_TORCH").map_or_else(|| PathBuf::from("/opt/koharu/torch"), PathBuf::from)
}

static DEVICE: OnceCell<Device> = OnceCell::const_new();

/// The device the host placed Headless Koharu on: a CUDA GPU's index, or `None`
/// for the CPU. Chosen once per process; a different one takes a restart.
static CHOSEN: OnceLock<Option<usize>> = OnceLock::new();

/// Chooses the device, before any model loads. False when another was
/// chosen already.
pub fn choose(gpu: Option<usize>) -> bool {
    *CHOSEN.get_or_init(|| gpu) == gpu
}

/// The device chosen, once one is.
#[must_use]
pub fn chosen() -> Option<Option<usize>> {
    CHOSEN.get().copied()
}

/// Where every model runs: the device `choose` named. A GPU that isn't there
/// is an error, not a quiet move to the CPU.
pub async fn device() -> Result<&'static Device> {
    DEVICE
        .get_or_try_init(|| async {
            let device = match CHOSEN.get().context("Headless Koharu isn't loaded on a device yet")? {
                None => Device { name: "CPU".to_owned(), index: 0, description: "CPU".to_owned(), backend: Backend::Cpu, integrated: false },
                Some(index) => cuda::probe().into_iter().find(|device| device.index == *index).with_context(|| format!("CUDA GPU {index} isn't available"))?,
            };
            load_torch(&device)?;
            if let Backend::Cuda { .. } = device.backend {
                cuda::hold_primary_context(device.index);
            }
            tracing::info!(device = %device.description, "models run here");
            Ok(device)
        })
        .await
}

/// libtorch's libraries for `backend`, in load order, before the shim.
fn libraries(backend: Backend) -> &'static [&'static str] {
    match backend {
        Backend::Cuda { .. } => &["libc10.so", "libc10_cuda.so", "libcaffe2_nvrtc.so", "libtorch_global_deps.so", "libtorch_cpu.so", "libtorch_cuda.so", "libtorch.so"],
        _ => &["libc10.so", "libtorch_global_deps.so", "libtorch_cpu.so", "libtorch.so"],
    }
}

/// Loads libtorch, then the shim, from the image's read-only folder, and
/// turns cuDNN on.
fn load_torch(device: &Device) -> Result<()> {
    let folder = torch_folder();
    let lib = folder.join("lib");
    for library in libraries(device.backend) {
        preload(&lib.join(library))?;
    }
    koharu_torch_sys::load(&[&folder.join("libkoharu-torch.so"), &lib.join("libtorch_cpu.so")])?;
    // SAFETY: the shim is loaded above, and this is its documented setter.
    let error = unsafe { koharu_torch_sys::aten_set_setting(koharu_torch_sys::ATEN_CUDNN_ENABLED, 1) };
    ensure!(error == 0, "libtorch has no cuDNN setting");
    Ok(())
}

/// Loads a library the shim depends on for the life of the process.
fn preload(path: &Path) -> Result<()> {
    use libloading::os::unix::{Library, RTLD_LOCAL, RTLD_NOW};
    // SAFETY: a library from the image's read-only folder, whose constructors
    // are libtorch's own.
    let library = unsafe { Library::open(Some(path), RTLD_NOW | RTLD_LOCAL) }.with_context(|| format!("couldn't load {}", path.display()))?;
    forget(library);
    Ok(())
}

/// What runs on the device. Headless Koharu has only libtorch; `Ggml` stays so the
/// kept crates' code compiles.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Library {
    Ggml,
    Torch,
}

/// A library's turn on the device. With libtorch alone on CUDA no turns are
/// needed; one lock still keeps two jobs from computing at once.
#[must_use]
pub struct Turn {
    _device: FairMutexGuard<'static, ()>,
}

impl Turn {
    pub fn take(_library: Library) -> Self {
        static TAKEN: FairMutex<()> = FairMutex::new(());
        Self { _device: TAKEN.lock() }
    }

    /// Between two steps of long work: a turn here never yields.
    pub fn pass(&mut self) {}
}

/// Koharu keeps a desktop awake during runs; a server has nothing to do.
pub struct Awake(());

#[must_use]
pub fn keep_awake() -> Awake {
    Awake(())
}

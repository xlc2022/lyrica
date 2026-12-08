//! The CUDA driver, read directly: which GPUs there are, their compute
//! capability and memory. Adapted from Koharu's koharu-runtime
//! `hardware/cuda.rs` (MIT OR Apache-2.0), Linux only.

use std::{
    ffi::{CStr, c_char, c_int, c_uint, c_void},
    sync::{Mutex, OnceLock, PoisonError},
};

use libloading::Library;

use crate::{Backend, Device, Memory};

const ATTRIBUTE_INTEGRATED: c_int = 18;
const ATTRIBUTE_COMPUTE_CAPABILITY_MAJOR: c_int = 75;
const ATTRIBUTE_COMPUTE_CAPABILITY_MINOR: c_int = 76;

/// PyTorch's CUDA 13.2 wheels need a 13.2 driver and run on Turing (7.5) and newer.
const MIN_DRIVER_VERSION: c_int = 13020;
const MIN_COMPUTE_CAPABILITY: u32 = 75;

type Init = unsafe extern "C" fn(c_uint) -> c_int;
type DeviceGetCount = unsafe extern "C" fn(*mut c_int) -> c_int;
type DeviceGet = unsafe extern "C" fn(*mut c_int, c_int) -> c_int;
type DeviceGetAttribute = unsafe extern "C" fn(*mut c_int, c_int, c_int) -> c_int;
type DeviceGetName = unsafe extern "C" fn(*mut c_char, c_int, c_int) -> c_int;
type DriverGetVersion = unsafe extern "C" fn(*mut c_int) -> c_int;
type DevicePrimaryCtxRetain = unsafe extern "C" fn(*mut *mut c_void, c_int) -> c_int;
type CtxPushCurrent = unsafe extern "C" fn(*mut c_void) -> c_int;
type CtxPopCurrent = unsafe extern "C" fn(*mut *mut c_void) -> c_int;
type MemGetInfo = unsafe extern "C" fn(*mut usize, *mut usize) -> c_int;

struct Cuda {
    // Keeps the library loaded while its function pointers are used.
    _library: Library,
    device_count: c_int,
    get_device: DeviceGet,
    get_device_attribute: DeviceGetAttribute,
    get_device_name: DeviceGetName,
    retain_primary_context: DevicePrimaryCtxRetain,
    push_context: CtxPushCurrent,
    pop_context: CtxPopCurrent,
    memory_info: MemGetInfo,
}

impl Cuda {
    fn load() -> Option<Self> {
        // The versioned name: the unversioned one may be a toolkit stub.
        // SAFETY: the system's CUDA driver library.
        let library = unsafe { Library::new("libcuda.so.1").ok()? };
        // SAFETY: each symbol is looked up by its exact driver API name and
        // cast to that function's C signature.
        unsafe {
            let init = *library.get::<Init>(b"cuInit\0").ok()?;
            let get_device_count = *library.get::<DeviceGetCount>(b"cuDeviceGetCount\0").ok()?;
            let get_driver_version = *library.get::<DriverGetVersion>(b"cuDriverGetVersion\0").ok()?;
            if init(0) != 0 {
                return None;
            }
            let mut driver_version = 0;
            if get_driver_version(&mut driver_version) != 0 {
                return None;
            }
            if driver_version < MIN_DRIVER_VERSION {
                tracing::warn!(driver_version, required = MIN_DRIVER_VERSION, "CUDA driver is too old");
                return None;
            }
            let mut device_count = 0;
            if get_device_count(&mut device_count) != 0 || device_count <= 0 {
                return None;
            }
            Some(Self {
                get_device: *library.get::<DeviceGet>(b"cuDeviceGet\0").ok()?,
                get_device_attribute: *library.get::<DeviceGetAttribute>(b"cuDeviceGetAttribute\0").ok()?,
                get_device_name: *library.get::<DeviceGetName>(b"cuDeviceGetName\0").ok()?,
                retain_primary_context: *library.get::<DevicePrimaryCtxRetain>(b"cuDevicePrimaryCtxRetain\0").ok()?,
                push_context: *library.get::<CtxPushCurrent>(b"cuCtxPushCurrent_v2\0").ok()?,
                pop_context: *library.get::<CtxPopCurrent>(b"cuCtxPopCurrent_v2\0").ok()?,
                memory_info: *library.get::<MemGetInfo>(b"cuMemGetInfo_v2\0").ok()?,
                _library: library,
                device_count,
            })
        }
    }

    fn handle(&self, index: c_int) -> Option<c_int> {
        let mut handle = 0;
        // SAFETY: `handle` is a valid out pointer.
        (unsafe { (self.get_device)(&mut handle, index) } == 0).then_some(handle)
    }

    fn attribute(&self, handle: c_int, attribute: c_int) -> Option<u32> {
        let mut value = 0;
        // SAFETY: `value` is a valid out pointer and `handle` a device the driver gave.
        if unsafe { (self.get_device_attribute)(&mut value, attribute, handle) } != 0 {
            return None;
        }
        u32::try_from(value).ok()
    }

    fn description(&self, handle: c_int) -> Option<String> {
        let mut buffer = [0u8; 256];
        // SAFETY: the driver writes at most `buffer.len()` bytes, NUL included.
        if unsafe { (self.get_device_name)(buffer.as_mut_ptr().cast(), buffer.len() as c_int, handle) } != 0 {
            return None;
        }
        Some(CStr::from_bytes_until_nul(&buffer).ok()?.to_string_lossy().into_owned())
    }

    fn device(&self, index: c_int) -> Option<Device> {
        let handle = self.handle(index)?;
        let major = self.attribute(handle, ATTRIBUTE_COMPUTE_CAPABILITY_MAJOR)?;
        let minor = self.attribute(handle, ATTRIBUTE_COMPUTE_CAPABILITY_MINOR)?;
        let compute_capability = major * 10 + minor;
        if compute_capability < MIN_COMPUTE_CAPABILITY {
            return None;
        }
        let name = format!("CUDA{index}");
        Some(Device {
            description: self.description(handle).unwrap_or_else(|| name.clone()),
            name,
            index: usize::try_from(index).ok()?,
            backend: Backend::Cuda { compute_capability },
            integrated: self.attribute(handle, ATTRIBUTE_INTEGRATED).unwrap_or(0) != 0,
        })
    }

    /// The device's primary context, retained once for the life of the process
    /// (later calls reuse it rather than adding a reference each time).
    fn context(&self, index: usize) -> Option<*mut c_void> {
        static HELD: Mutex<Vec<(usize, usize)>> = Mutex::new(Vec::new());
        let mut held = HELD.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(&(_, context)) = held.iter().find(|(at, _)| *at == index) {
            return Some(context as *mut c_void);
        }
        let handle = self.handle(c_int::try_from(index).ok()?)?;
        let mut context = std::ptr::null_mut();
        // SAFETY: `context` is a valid out pointer; the reference is never released.
        if unsafe { (self.retain_primary_context)(&mut context, handle) } != 0 {
            return None;
        }
        held.push((index, context as usize));
        Some(context)
    }
}

fn driver() -> Option<&'static Cuda> {
    static DRIVER: OnceLock<Option<Cuda>> = OnceLock::new();
    DRIVER.get_or_init(Cuda::load).as_ref()
}

/// Every CUDA GPU Headless Koharu can use.
pub(crate) fn probe() -> Vec<Device> {
    let Some(driver) = driver() else {
        return Vec::new();
    };
    (0..driver.device_count).filter_map(|index| driver.device(index)).collect()
}

/// Retains the primary context of GPU `index` before libtorch's first use, so
/// its static destructors at exit don't outlive it (Koharu's reason, kept).
pub(crate) fn hold_primary_context(index: usize) {
    if driver().and_then(|driver| driver.context(index)).is_none() {
        tracing::warn!("couldn't hold the CUDA primary context");
    }
}

/// GPU `index`'s free and total memory, read in its primary context.
pub(crate) fn memory(index: usize) -> Option<Memory> {
    let driver = driver()?;
    let context = driver.context(index)?;
    let (mut free, mut total) = (0usize, 0usize);
    // SAFETY: the context was retained above; it is pushed on this thread,
    // queried and popped again, and the out pointers are valid.
    unsafe {
        if (driver.push_context)(context) != 0 {
            return None;
        }
        let status = (driver.memory_info)(&mut free, &mut total);
        let mut popped = std::ptr::null_mut();
        (driver.pop_context)(&mut popped);
        (status == 0).then(|| Memory { free: free as u64, total: total as u64 })
    }
}

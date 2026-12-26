# GPU configuration

Use the standard [host installation](host-installation.md) for a supported
NVIDIA card with the vendor driver. The sections below cover AMD backends
and optional hardware-specific changes.

Check the exact GPU and driver version before changing a driver or kernel
module. Plan for a reboot and keep console access to the machine.

## AMD GPUs

ROCm runs all functions, but only on the GPUs for which its images are
built. No AMD configuration was tested on hardware.

- **Vulkan.** For all other AMD GPUs, such as Vega or a Radeon 780M, the
  script selects **Vulkan**. Vulkan runs only llama.cpp (GGUF) models.
  There is no vLLM and no image model, and voices run on the CPU.
- **Your own selection.** `--amd-backend` lets you select the backend.
- **A 780M on ROCm.** `--hsa-override 11.0.0` runs a 780M on ROCm as a
  gfx1100. AMD does not support this. It operates on some machines and not
  on others.
- **Integrated GPUs.** The host does not use an integrated GPU adjacent to
  a discrete GPU until you clear **Left out** in its **Edit** on the
  dashboard.

[host/README.md](../../host/README.md#amd-gpus) lists the supported GPUs
and the memory that an integrated GPU can use.

## A CMP 100-210

The CMP 100-210 (PCI ID `10de:1df4` or `10de:1d84`) is a mining card with
throttled FP16 tensor cores. The details are in
[host/README.md](../../host/README.md#image-models).

**llama.cpp.** The script detects the card and uses a llama.cpp that checks
the tensor cores at each start. If the cores are throttled, quantized
models use the int8 units of the card, and flash attention does not use the
tensor cores. This reads prompts approximately three times as fast as the
stock image.

**The image.** If the image that CI built includes the GPUs of the host,
the script downloads it (some GB). If not, the script builds the image on
the machine, which took 25 minutes on a 4-core machine. The script tells
you which of the two it does. `LYRICA_HOST_REGISTRY` points the script to a
different registry, such as the registry of a Forgejo instance.

**Images with a second NVIDIA card.** On a machine with a CMP and a
different NVIDIA card, a first install puts images on the other card with
ComfyUI, which also edits. A `COMFY_GPU` list that names the two cards
drops the CMP, because ComfyUI cannot run on it.

**Images with only CMPs.** If the image GPUs are only CMPs (`COMFY_GPU`,
the first card in the list), the host does not start ComfyUI.
stable-diffusion.cpp makes the images. The script downloads it in the same
way, or builds it in 18 minutes.

- stable-diffusion.cpp only creates images. It runs Z-Image, Krea 2 and
  SDXL recipes without LoRAs.
- The first image after a load takes approximately 2.5 minutes, while the
  server converts the weights to Q8_0. A GGUF keeps its own quantisation.
- Krea 2 has its own starter there, Krea 2 Turbo Q5 (GGUFs, approximately
  13.4 GB), which goes into the 16 GB of the card. It needs approximately
  70 seconds for an image after the load, and 2.5 minutes cold.

**Dictation and voices.**

- vLLM models cannot run on the card. With only CMPs, the installer does
  not install vLLM.
- Thus dictation runs on whisper.cpp, with its own starter (large-v3-turbo
  q8_0).
- Voices run on the card with an older cuDNN. Thus, on such a host, a
  Blackwell card cannot run voices.

### Unlock the card

You can unlock the card at each boot
([cmp100-unlock](https://github.com/mintoriakamoto/CMP100-210xFULLTENSORSxGEN3x1)).
The unlock gives full-rate tensor cores and PCIe Gen3. The card loses the
unlock at power-off.

- Prompts read approximately two times as fast again.
- An image takes approximately 20 seconds, not 27 (Z-Image Turbo,
  1024×1024, 8 steps).
- A model that is already in memory loads approximately 3 times as fast.
- A recipe whose parts go into the memory of the card at F16 runs at F16.
  The parts of Z-Image do not on a 16 GB card. Thus Z-Image stays at Q8_0
  with flash attention on.
- The images find the unlock automatically at each start.

**Debian or Ubuntu.** `install.sh` offers the unlock. You can also run
`host/cmp-unlock.sh`. Then restart the machine. The unlock has these
requirements and effects:

- It needs the proprietary NVIDIA driver (not `-open`) from a branch
  between 525 and 580. Branch 580 is the last for Volta. Below 570, or
  below 575 with Strata, the host needs Docker 28 or later.
- It needs Secure Boot off and the headers of the kernel.
- It builds a kernel module.
- It blacklists `nouveau` and `nvidia_drm`. Thus a desktop that an NVIDIA
  card draws loses its display.

**NixOS.** Set `services.lyrica-host.cmpUnlock.enable = true;`. Then run
`nixos-rebuild boot` and restart the machine. NixOS uses the 580 driver
with the proprietary modules.

**Check.**

- `journalctl -u cmp100-unlock -b` must end with `PASS`.
- `cmp100-bench` must report approximately 37 cycles for each instruction.
  A locked card reports 512.
- Without root, run `docker exec lyrica-host-llamacpp-1 /app/tensor-probe`.
  It prints `full` or `throttled`. If it prints nothing, CUDA itself fails
  in the container, and no model can use the GPU.

**A card with blown Gen3 fuses.** The boot run fails with
`OPT_PCIE_BOOT_GEN23/GEN3_DISABLE fused`.

1. Set `CMP100_PCIE=2` in `/etc/cmp100-unlock.conf`. The file overrides the
   `--gen2` of the unit.
2. Run `sudo cmp100-unlock --force` one time, or restart the machine.
3. Check the journal again.

**Skip or undo.**

- To skip the unlock for one boot, add `cmp100.skip` to the kernel command
  line.
- To undo it, run `host/cmp-unlock.sh --remove`, or set the option to
  false.
- A manual run refuses while the containers of the host hold the GPU.

## Full-rate tensor math

GeForce cards run FP16, BF16 and TF32 tensor math at half the rate of the
same chip in a workstation card.
[gpu-unlock](https://github.com/Zagitta/gpu-unlock) is a kernel module that
removes that limit at each boot, before the NVIDIA driver loads. It is
optional and off by default.

**Effect.**

- Upstream reports faster prompt reads on vLLM (25 to 55%) and faster image
  and video generation. It reports a small change for quantized GGUF
  models and for token output.
- On an RTX 3090 with NixOS, a warm Krea 2 image changed from 14.9 to 9.4
  seconds. A Qwen-Image edit changed from 11.1 to 7.0 seconds. A 5-second
  Wan 14B clip changed from 427 to 283 seconds.

**Cards.**

- GeForce RTX 30 is stable upstream. RTX 20 and RTX 40 are experimental.
- RTX 50, workstation cards and the CMP 100-210 are not supported. The CMP
  has its own unlock ([Unlock the card](#unlock-the-card)).
- The module was tested here on one RTX 3090 with NixOS. The Debian script
  has not run.

**Debian or Ubuntu.** Run `host/gpu-unlock.sh`. The script does these
steps:

1. It lists the cards that it can unlock and asks for your approval.
2. It fetches the pinned upstream commit and two files from the NVIDIA
   driver. It checks them against pinned checksums.
3. It builds DKMS packages and installs them.
4. It adds `gpu_unlock.targets=all` to the kernel command line of GRUB,
   through `/etc/default/grub.d/lyrica-gpu-unlock.cfg`.

- Without GRUB, add that parameter yourself.
- Keep the headers package of your distribution installed
  (`linux-headers-amd64`, `linux-headers-generic`). Then DKMS builds the
  module for new kernels.
- With Secure Boot, enroll the key of DKMS the first time
  (`mokutil --import`).

**NixOS.** Set `services.lyrica-host.gpuUnlock.enable = true;`, then run
`nixos-rebuild boot`. The firmware is unfree. If you use an
`allowUnfreePredicate`, also permit `gpu-unlock-firmware`.

**Check.** Restart the machine. `journalctl -k -b | grep gpu_unlock` must
show `unlocked` for each card.

**Undo.**

- Run `host/gpu-unlock.sh --remove` and restart the machine.
- On NixOS, set the option to false and rebuild, or start the previous
  generation.
- For one boot, delete `gpu_unlock.targets=all` in the editor of the boot
  menu.

**Security.** The module runs as root before the driver. If `lyricad` runs
on the same machine, this is the machine that contains the memory of
Lyrica.

- At the pinned commit, the module opens no network connection and writes
  no files.
- It changes only the cards that it supports, through their registers and
  the signed firmware of NVIDIA.
- A suspend removes the unlock, and the module applies it again on resume.
  Hibernation is not included.

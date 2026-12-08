//! Model files by their Hugging Face repository and commit, as Koharu's crates
//! name them, read from the host's models folder (mounted read-only), where
//! the host's downloader put each file after checking the hub's SHA-256. Each
//! file is checked here again, against the hash pinned below, before a model
//! reads it. A file not pinned here, or missing, or different, is an error.

use std::{
    collections::HashMap,
    io::Read,
    path::PathBuf,
    sync::{LazyLock, Mutex},
};

use anyhow::{Context, Result, bail, ensure};
use sha2::{Digest, Sha256};

/// A Hugging Face model or dataset at a pinned commit.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct Repository {
    id: &'static str,
    commit: &'static str,
    /// A dataset, kept under `datasets/<id>` as the host's downloader puts it.
    dataset: bool,
}

/// Every file Headless Koharu may read: (repository, commit, file) → SHA-256,
/// a dataset's repository written `datasets/<id>`. The starter downloads
/// exactly these (host/src/koharu.ts). The fonts are the faces Koharu's
/// renderer config names, from its `mayocream/fonts` dataset, and its index.
const PINNED: &[(&str, &str, &str, &str)] = &[
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "index.json", "7a56a72bd5eec432d947414f68394a8de27b105a2b803e6d3b9f4ee5d243fa62"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "Adobe 宋体 Std L.otf", "a0d4b5a9d80162e4d28345813efdb56ee39f4b7b839eab0812125c749bf826c3"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "Adobe 明體 Std L.otf", "eb8babf4b99ede6dfeb62aa548f1f72eedda0d9342eee091af43632589266eb5"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "Adobe 黑体 Std R.otf", "1bc0501f5a5f3e733102ed3a3b1e5e5680d6295e9d4dada4786f8f9717477610"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "Anime Ace 3 BB Regular.otf", "c4fef130527262914f1888aa8082101eb32491c44dff35239d67a4c6c448bba0"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "Anime Ace 3 BB Italic.otf", "f044516684278226fe15f5bcacf4a662199be65bc59530eccdb5aa942bebbae9"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "Anime Ace 3 BB Bold.otf", "136bb5d3d0f60e63972831f5ade6b9674406285a31980b2e48aa0f14ca2331ed"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "Anime Ace 3 BB Bold Italic.otf", "b11342e61199ad69ad98ebecd64339ad3da165e06fb7ed2a9c114f8cff62a2a9"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "Ashcan BB.otf", "3ed9f31d625e29c9d6b2846dd1b887a8809ae7678cc475ca016e5a6ce3200b3b"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "Ashcan BB Bold.otf", "121674288b11e9e9a991a35969a2243e64796687ee79c3d5ff6969dd9348104f"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "CCVictorySpeechLower Regular.otf", "00a74f3d961513006a7e135b6ab19770815e60fa6cca2aa44fedb0b18bd4da0e"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "CCVictorySpeechLower Italic.otf", "c8b8e95b97497a3acfa7113c64178ad04db2427ad75ad9c85804789af10bd0e5"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "CCVictorySpeechLower Bold.otf", "e499b7da0adf0a872aef893bf1cef6061e235a1adf36f470956cac8aa04a6ec8"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "CCVictorySpeechLower Bold Italic.otf", "4f1d37d1d009ff5c5dc60439b34c2fc65bb183ee82d45974ac5369de6009232d"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "CCWildWords Regular.otf", "e835c07c101ec45442dd68dd791e46f50440d5b906fe2543033ebb9b5e0423af"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "CCWildWords Italic.otf", "e8d354d6d5e787902ac1e965c24f2fe48420895abe916cea4f480497bbd9889e"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "CCWildWords Bold.otf", "36a5cf7fc8ce6459d8fd50c77f93710961a983fe441feb4fc2f71cef136520bd"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "CCWildWords Bold Italic.otf", "c678a77a232e60742d1e0c9e869716553f6a6e70db76e9f8ad23d2139ae0e067"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "CreativeBlock BB Regular.otf", "29416f7086f2c964e97342bf9c1d8642cf98ff012ace4b203a36513bcb83dd92"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "CreativeBlock BB Bold.otf", "bc51514f15950654958be290ef53f47c8e4697fa943d43827e52dfa12d328106"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "CRＣ＆Ｇ由紀葉太楷書体.ttf", "b49bf17c54c18dc90f79be21057386cdb05e31aa1450282bedafcc2f0caa8027"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "FOT-スランプ Std DB.otf", "54274f6f0292c7dd56bd30af74613549af9554f62ed291011396423dea105d52"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "Komika Slick.ttf", "07e5500e93bffb3b5f8c8f485c59b364ff304e4f97fe75768a04174a1b9ec0a8"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "Komika Slick Italic.ttf", "90c4837d7b902899b07973de57d78dd6985709dc2649b7ffacead00dc36ad478"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "ManEater BB.otf", "b3d23253f48b51985dcfce3f45e02a4d30e06a214d931c317a26a23689e0e3a2"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "ManEater BB Bold.otf", "6bfa3e2e3e876829e07768d429ecca0d77d93e859fb5e27efe65799ddca9f729"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "Ninjutsu BB.otf", "7c3850e128f53a4a74794c8cc3da42ba85677dd5ddd4cc9bde168bd88671c909"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "Ninjutsu BB Italic.otf", "a00162e233efdc0b4ccbd56afff869d6b16a1edeffd988d01d2d84804342ce68"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "Ninjutsu BB Bold.otf", "a8dda0de495f6b49372c58113542e4c775fbda43bdedb3e204e346de725f5c76"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "Voice Activated BB.otf", "ef838749548e5966af0d49a5380f58aad5f214237220079d1402a573687848c6"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "Voice Activated BB Italic.otf", "ca3fdd61e0adac706642cf5ec6a8f48fe11a8a27ec814174ecea746a7c8289ee"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "Voice Activated BB Bold.otf", "c2788ede6c204f09a0833e5afc241c70acbc2b4b7215dab666bfb2a64413104a"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "Voice Activated BB Bold Italic.otf", "e8d55accd83d2d74d030e6a7d7bcbda919b8cf0f38c005e77c4fc0067a4533dd"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "华康POP1体W5.ttf", "466ecb914e8b07c5fe34d1fc2072f0075d15d8bfd365ba3d2ae34761a0db5e41"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "国祥手写体 常规.ttf", "55290a19eec0e15c64cebf6edb36a1f0fb32d08d569ed7f2d1c6579dac1689c1"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "小塚ゴシック Pr6N EL.otf", "9640d7675c273e7fc8cd4d22d84723197dc901886c78e4842c7116d368dd652e"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "小塚ゴシック Pr6N L.otf", "cc900470ba695575926301fea25bae2daf29e89f2acde0ebafe29dc4c278e05e"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "小塚ゴシック Pr6N R.otf", "9cfee433616eada15ddba751288430e3b1790a67b67f0c053245acaa8c76f0c0"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "小塚ゴシック Pr6N M.otf", "c3d6818545ada53317f5c2ad83221e7636dc865329abd2c0fbcaae597a899466"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "小塚ゴシック Pr6N B.otf", "67ccfb61642dbc4fc7de95f19d6e34e1166d333ff62bfd3da51d1faf60db1358"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "小塚ゴシック Pr6N H.otf", "ffc24201aec844ef69c3a0dddfaf0780cbe7ced40d34cb5b2213c70c18197215"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "小塚明朝 Pr6N EL.otf", "47cbd6c692d2d252b8e365cb55e3b1331735894ec4354b2be8d44af3bebddd79"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "小塚明朝 Pr6N L.otf", "9cd6956740d7c68ca28b806041e1ac620e9914962d74996fae0afd06b451c8cd"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "小塚明朝 Pr6N R.otf", "63ef233e9f79520f3a3cb8af4736c9d528042c3880b805729d7a6747cf706069"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "小塚明朝 Pr6N M.otf", "db98bdef6fce0331c7404c1c3de42cfd93576c3d1774448cde9b8334a7dac17e"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "小塚明朝 Pr6N B.otf", "fe7e36b85dba35476a35e6a4aff9cdfbd8a9bbf5720e0614f3f50e1fb13418e4"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "小塚明朝 Pr6N H.otf", "d2904e91b956d2c7c790a20579a05db568c517552ad073d730673a8d83778fab"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "微軟正黑體 Light.ttf", "4f637b56db5663cca9364cdfec89c548161bf1a88a5e05f333b9b80c15db045b"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "微軟正黑體.ttf", "38c2b5a9b5c63203d8cfd3f82dcbfb1e0730d184b7d75447e9c7592b17c8dc48"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "微軟正黑體 Bold.ttf", "a280fb0c4ad0adc513e659822835e74d8e0e600d6de1233c92a71dfc90128411"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "思源黑体 CN ExtraLight.otf", "4059a1eeb685cc8602ab294164cb3adf974ebab720c49f1caf280781ae26e0c4"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "思源黑体 CN Light.otf", "317e53f4b71c757b9c2317354570f03dacae2321cbd6eb3f256c0b71c45610da"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "思源黑体 CN Normal.otf", "df5ff3ec41c52fa0bf63239e4ac056bdba0f3ef6510c71ebe4dc3b78cbd2370b"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "思源黑体 CN Regular.otf", "14ec9d09dad83098938370be17170a747d63084022b05710e3d34b4ddb359091"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "思源黑体 CN Medium.otf", "f748b45d0253b2a9b80315a287daca65874f297122683c9e9eaf2ca16cbc283f"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "思源黑体 CN Bold Bold.otf", "97e5eff6dd208ccb814726458c8c7ab4b59327c62b9ee8df3440e7e835209ab9"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "思源黑体 CN Heavy Bold.otf", "f178cae1188a31e7f5bdb268da9253b32c893aec56e0977118371aaf4cfc90f6"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "方正准圆_GBK.ttf", "fd32235c14e9c5f41af2c2c9f2051d98d14e4d6dae48113fb8d37fcb63f532db"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "方正行楷_GBK [FZXKK--GBK1-0].ttf", "352edb4eaeeb2572ece2e85aa0626e97bc09f8b256e54879f15994655ae65357"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "方正行楷_GBK.ttf", "2c112e1547f5d434f3716866ca3c4f721e13586fc36f2f056e26ae3526516207"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "方正隶变_GBK.ttf", "373c0b1e267077567d0a0ff659969ff871d8b0231e8dfbb2a785bbc8918e029f"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "瀬戸フォント.ttf", "af54468357473617a77515436f7dca8f9376690aa514f3a7dbfc36a3b3f8229e"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "華康POP1體W7.ttf", "d5a6488af8df3e8070a870a597517896dde6b42fb5f08a90596f5733600af388"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "華康儷特圓.ttf", "19ae48d68d65652450cc21b8fb07b1c734ff8a5fc396330add49e6923526c62d"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "華康漆隸體斜W5.ttf", "945e2f6e46bb626a6a387c6f28f3280964539ad312736673db32595bd7e85892"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "華康超特楷體斜.ttf", "197c0d91386cb932bb67c93ffdb8b0160059cd25366c40283ad54def9c78da4b"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "華康鋼筆體W2.ttf", "375d1b2a7193b1b4c7d869a1a6b56685e4d831f12c3f49e5153a1aad907e3050"),
    // A picture's lines are lettered in Helvetica Neue (the operator's pick).
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "Helvetica Neue LT Pro 55 Roman.otf", "df949d31436f31acc236c7ca97c37f9308ac281f94a6553a461ac32a9773f310"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "Helvetica Neue LT Pro 65 Medium.otf", "7c8692e9ffe98147a573bfc15e63a6c2fcfb8676711194cd501d358a31a6be8d"),
    ("datasets/mayocream/fonts", "304901a868bebd5f31f95664a462e5839873d939", "Helvetica Neue LT Pro 75 Bold.otf", "9a5ed335841f575089947e3ee53d064139db6d877ef282a15e1ea20030af583c"),
    ("mayocream/koharu-layout-highres", "68077eb09401a46e548190ff2786bd405113ea8b", "config.json", "ef4697d18fcdab4e9237e1e6890ea6e7efe4efa063f0088e3600e43fb72a7c29"),
    ("mayocream/koharu-layout-highres", "68077eb09401a46e548190ff2786bd405113ea8b", "model.safetensors", "03de2f77281974f5084cdd8652ace2b55dc15ac0378aed66654e62537cdda255"),
    ("JustANormalTinkerer/hayai-ocr-v2.7-supernova", "b00317ed69fccee5f787187d913fcf8a96f37f65", "config.json", "e5cf0e59b888ef29155edb40b28f42184b1e22523fca3b38ba62261e743cb91b"),
    ("JustANormalTinkerer/hayai-ocr-v2.7-supernova", "b00317ed69fccee5f787187d913fcf8a96f37f65", "model.safetensors", "3d8c1971cfb7d2e6d8070041389673ceefed5dc597c9cefbc13be54f837f53cf"),
    ("JustANormalTinkerer/hayai-ocr-v2.7-supernova", "b00317ed69fccee5f787187d913fcf8a96f37f65", "tokenizer.json", "f8a0a909c628a684fe463094614e236a8b1d3609e7770f77e7beafaf1056bf13"),
    ("mayocream/lama-manga", "f91c85b26913b3e83f9877867b4c336da3675238", "lama-manga.safetensors", "a790515e9da839b8d89af7d565ceb110d908b7d6fbdb991f2acb2ec7d9b08bdb"),
    ("AEmotionStudio/lama-inpainting", "d194c0932b1b022f0e34b9e574dc25e24db27c27", "big-lama.safetensors", "12cb5eb5d515400f262b48d4e7c1994183e170aedb4b86699d9a55b770038e16"),
    ("PaddlePaddle/PP-OCRv5_server_det_onnx", "dcf248c4dcc064c6d030db241255f9e8fbc6733a", "inference.onnx", "10803475a591f7dc623e24670fb5752ec94d39a1f8cf069aac1b6f0ce19cfc85"),
    ("mayocream/yuzumarker-fontdetection", "c58f09e7151904f5b6d3f1e6c5678558a16d5ea9", "model.safetensors", "3a9bb6e52cb715d1d7accf9df195cd6f94ed5a4d539118d54a2530250ce7b100"),
    ("mayocream/yuzumarker-fontdetection", "c58f09e7151904f5b6d3f1e6c5678558a16d5ea9", "kernels.json", "5f2659670fd7151ad7767d9165076313ea87a68cdd7bb0662a748eb076cc7f3a"),
    ("muscgab/manga-ocr-ar-experimental", "20208154a8d34dc6e5fc13ba81bc35f0a2f1a26e", "config.json", "692bf989b2e2b37f8c2e99f9f3f8ac0876302749dc5bd74541f14905b906a4ec"),
    ("muscgab/manga-ocr-ar-experimental", "20208154a8d34dc6e5fc13ba81bc35f0a2f1a26e", "model.safetensors", "11a599c54919884a6bef61e7070ec40f0a618c8f1ecfa5a6198122e990981d21"),
    ("muscgab/manga-ocr-ar-experimental", "20208154a8d34dc6e5fc13ba81bc35f0a2f1a26e", "vocab.json", "f3b40a15fbad71338097273d4e6e5c7f45bec339e7e5741ef0abf9c53a519701"),
];

/// Where the host keeps Hugging Face files: `<models>/lyrica/huggingface/<repo>/<file>`.
fn root() -> PathBuf {
    std::env::var_os("KOHARU_MODELS").map_or_else(|| PathBuf::from("/models/lyrica/huggingface"), PathBuf::from)
}

/// Files already checked in this process, so a model reloaded after an
/// unload isn't hashed again. The folder is read-only to this process.
static CHECKED: LazyLock<Mutex<HashMap<PathBuf, ()>>> = LazyLock::new(Default::default);

impl Repository {
    #[must_use]
    pub const fn model(id: &'static str, commit: &'static str) -> Self {
        Self::pinned(id, commit, false)
    }

    #[must_use]
    pub const fn dataset(id: &'static str, commit: &'static str) -> Self {
        Self::pinned(id, commit, true)
    }

    const fn pinned(id: &'static str, commit: &'static str, dataset: bool) -> Self {
        let hash = commit.as_bytes();
        assert!(hash.len() == 40, "a commit hash has 40 digits");
        Self { id, commit, dataset }
    }

    /// Whether `pinned` (a PINNED repository) names this one.
    fn is(&self, pinned: &str) -> bool {
        match pinned.strip_prefix("datasets/") {
            Some(id) => self.dataset && id == self.id,
            None => !self.dataset && pinned == self.id,
        }
    }

    /// The paths of the files `names` names, in the same order, each checked
    /// against its pinned SHA-256 the first time.
    pub async fn resolve<const N: usize>(&self, names: [&str; N]) -> Result<[PathBuf; N]> {
        let mut paths = Vec::with_capacity(N);
        for name in names {
            let expected = PINNED
                .iter()
                .find(|(id, commit, file, _)| self.is(id) && *commit == self.commit && *file == name)
                .map(|(.., sha)| *sha)
                .with_context(|| format!("{}@{} {name} isn't one of Headless Koharu's pinned files", self.id, self.commit))?;
            ensure!(!name.contains("..") && !name.starts_with('/'), "a model file name stays in its repository");
            let path = if self.dataset { root().join("datasets") } else { root() }.join(self.id).join(name);
            if !CHECKED.lock().expect("not poisoned").contains_key(&path) {
                let check = path.clone();
                let actual = tokio::task::spawn_blocking(move || sha256(&check)).await??;
                if actual != expected {
                    bail!("{} {name} doesn't match its pinned SHA-256; download it again from the host's dashboard", self.id);
                }
                CHECKED.lock().expect("not poisoned").insert(path.clone(), ());
            }
            paths.push(path);
        }
        Ok(paths.try_into().expect("N paths"))
    }
}

fn sha256(path: &std::path::Path) -> Result<String> {
    let mut file = std::fs::File::open(path).with_context(|| format!("{} is missing; install Headless Koharu's models from the host's dashboard", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1 << 20];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

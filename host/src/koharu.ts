// Headless Koharu (host/koharu/, docs/briefs/headless-koharu.md): the picture
// translator built from Koharu's detection, OCR, clean-up and lettering. It
// reads the text in a picture and letters the caller's translations back in;
// it never translates. Its models are the files below, downloaded like any
// other into lyrica/huggingface/<repo>/ and checked against the hub's hashes
// (the server, read-only and offline, reads them as they are); with
// all of them here the library lists one model, "koharu", which the
// scheduler places on one GPU like a voice model.
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { HostError } from "./http.ts";
import { poll, type Backend } from "./backends.ts";
import type { TextModel } from "./library.ts";
import type { Option } from "./placement.ts";

export interface KoharuFile {
  repo: string;
  revision: string;
  file: string;
  sha256: string;
  size: number;
}

/**
 * The files Headless Koharu needs, the one list of them, at pinned commits:
 * Koharu Layout
 * HighRes (detection), Hayai OCR v2.7 (reading), LaMa manga (clean-up),
 * YuzuMarker font detection (each line's kind of face), Koharu's lettering
 * fonts, and for pictures other than comics PP-OCRv5's text detector and
 * Big-LaMa (clean-up).
 */
export const KOHARU_FILES: KoharuFile[] = [
  { repo: "mayocream/koharu-layout-highres", revision: "68077eb09401a46e548190ff2786bd405113ea8b", file: "config.json", sha256: "ef4697d18fcdab4e9237e1e6890ea6e7efe4efa063f0088e3600e43fb72a7c29", size: 551 },
  { repo: "mayocream/koharu-layout-highres", revision: "68077eb09401a46e548190ff2786bd405113ea8b", file: "model.safetensors", sha256: "03de2f77281974f5084cdd8652ace2b55dc15ac0378aed66654e62537cdda255", size: 186458372 },
  { repo: "JustANormalTinkerer/hayai-ocr-v2.7-supernova", revision: "b00317ed69fccee5f787187d913fcf8a96f37f65", file: "config.json", sha256: "e5cf0e59b888ef29155edb40b28f42184b1e22523fca3b38ba62261e743cb91b", size: 540 },
  { repo: "JustANormalTinkerer/hayai-ocr-v2.7-supernova", revision: "b00317ed69fccee5f787187d913fcf8a96f37f65", file: "model.safetensors", sha256: "3d8c1971cfb7d2e6d8070041389673ceefed5dc597c9cefbc13be54f837f53cf", size: 633564960 },
  { repo: "JustANormalTinkerer/hayai-ocr-v2.7-supernova", revision: "b00317ed69fccee5f787187d913fcf8a96f37f65", file: "tokenizer.json", sha256: "f8a0a909c628a684fe463094614e236a8b1d3609e7770f77e7beafaf1056bf13", size: 1247253 },
  { repo: "mayocream/lama-manga", revision: "f91c85b26913b3e83f9877867b4c336da3675238", file: "lama-manga.safetensors", sha256: "a790515e9da839b8d89af7d565ceb110d908b7d6fbdb991f2acb2ec7d9b08bdb", size: 204332996 },
  { repo: "PaddlePaddle/PP-OCRv5_server_det_onnx", revision: "dcf248c4dcc064c6d030db241255f9e8fbc6733a", file: "inference.onnx", sha256: "10803475a591f7dc623e24670fb5752ec94d39a1f8cf069aac1b6f0ce19cfc85", size: 88116791 },
  { repo: "AEmotionStudio/lama-inpainting", revision: "d194c0932b1b022f0e34b9e574dc25e24db27c27", file: "big-lama.safetensors", sha256: "12cb5eb5d515400f262b48d4e7c1994183e170aedb4b86699d9a55b770038e16", size: 204348820 },
  { repo: "mayocream/yuzumarker-fontdetection", revision: "c58f09e7151904f5b6d3f1e6c5678558a16d5ea9", file: "model.safetensors", sha256: "3a9bb6e52cb715d1d7accf9df195cd6f94ed5a4d539118d54a2530250ce7b100", size: 144778040 },
  { repo: "mayocream/yuzumarker-fontdetection", revision: "c58f09e7151904f5b6d3f1e6c5678558a16d5ea9", file: "kernels.json", sha256: "5f2659670fd7151ad7767d9165076313ea87a68cdd7bb0662a748eb076cc7f3a", size: 64414 },
  // The lettering fonts: Koharu's own, the faces its renderer config names from its mayocream/fonts dataset, and
  // the dataset's index (not an LFS file, so the hub gives its git SHA-1, which the download checks).
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "index.json", sha256: "7a56a72bd5eec432d947414f68394a8de27b105a2b803e6d3b9f4ee5d243fa62", size: 6502901 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "Adobe 宋体 Std L.otf", sha256: "a0d4b5a9d80162e4d28345813efdb56ee39f4b7b839eab0812125c749bf826c3", size: 15589912 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "Adobe 明體 Std L.otf", sha256: "eb8babf4b99ede6dfeb62aa548f1f72eedda0d9342eee091af43632589266eb5", size: 10174452 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "Adobe 黑体 Std R.otf", sha256: "1bc0501f5a5f3e733102ed3a3b1e5e5680d6295e9d4dada4786f8f9717477610", size: 12268676 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "Anime Ace 3 BB Regular.otf", sha256: "c4fef130527262914f1888aa8082101eb32491c44dff35239d67a4c6c448bba0", size: 22444 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "Anime Ace 3 BB Italic.otf", sha256: "f044516684278226fe15f5bcacf4a662199be65bc59530eccdb5aa942bebbae9", size: 24004 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "Anime Ace 3 BB Bold.otf", sha256: "136bb5d3d0f60e63972831f5ade6b9674406285a31980b2e48aa0f14ca2331ed", size: 23988 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "Anime Ace 3 BB Bold Italic.otf", sha256: "b11342e61199ad69ad98ebecd64339ad3da165e06fb7ed2a9c114f8cff62a2a9", size: 24416 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "Ashcan BB.otf", sha256: "3ed9f31d625e29c9d6b2846dd1b887a8809ae7678cc475ca016e5a6ce3200b3b", size: 30956 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "Ashcan BB Bold.otf", sha256: "121674288b11e9e9a991a35969a2243e64796687ee79c3d5ff6969dd9348104f", size: 30792 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "CCVictorySpeechLower Regular.otf", sha256: "00a74f3d961513006a7e135b6ab19770815e60fa6cca2aa44fedb0b18bd4da0e", size: 193632 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "CCVictorySpeechLower Italic.otf", sha256: "c8b8e95b97497a3acfa7113c64178ad04db2427ad75ad9c85804789af10bd0e5", size: 199744 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "CCVictorySpeechLower Bold.otf", sha256: "e499b7da0adf0a872aef893bf1cef6061e235a1adf36f470956cac8aa04a6ec8", size: 189108 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "CCVictorySpeechLower Bold Italic.otf", sha256: "4f1d37d1d009ff5c5dc60439b34c2fc65bb183ee82d45974ac5369de6009232d", size: 197536 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "CCWildWords Regular.otf", sha256: "e835c07c101ec45442dd68dd791e46f50440d5b906fe2543033ebb9b5e0423af", size: 92760 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "CCWildWords Italic.otf", sha256: "e8d354d6d5e787902ac1e965c24f2fe48420895abe916cea4f480497bbd9889e", size: 91160 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "CCWildWords Bold.otf", sha256: "36a5cf7fc8ce6459d8fd50c77f93710961a983fe441feb4fc2f71cef136520bd", size: 89604 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "CCWildWords Bold Italic.otf", sha256: "c678a77a232e60742d1e0c9e869716553f6a6e70db76e9f8ad23d2139ae0e067", size: 91628 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "CreativeBlock BB Regular.otf", sha256: "29416f7086f2c964e97342bf9c1d8642cf98ff012ace4b203a36513bcb83dd92", size: 21924 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "CreativeBlock BB Bold.otf", sha256: "bc51514f15950654958be290ef53f47c8e4697fa943d43827e52dfa12d328106", size: 22956 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "CRＣ＆Ｇ由紀葉太楷書体.ttf", sha256: "b49bf17c54c18dc90f79be21057386cdb05e31aa1450282bedafcc2f0caa8027", size: 5206184 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "FOT-スランプ Std DB.otf", sha256: "54274f6f0292c7dd56bd30af74613549af9554f62ed291011396423dea105d52", size: 3027480 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "Komika Slick.ttf", sha256: "07e5500e93bffb3b5f8c8f485c59b364ff304e4f97fe75768a04174a1b9ec0a8", size: 87324 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "Komika Slick Italic.ttf", sha256: "90c4837d7b902899b07973de57d78dd6985709dc2649b7ffacead00dc36ad478", size: 71320 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "ManEater BB.otf", sha256: "b3d23253f48b51985dcfce3f45e02a4d30e06a214d931c317a26a23689e0e3a2", size: 12132 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "ManEater BB Bold.otf", sha256: "6bfa3e2e3e876829e07768d429ecca0d77d93e859fb5e27efe65799ddca9f729", size: 11928 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "Ninjutsu BB.otf", sha256: "7c3850e128f53a4a74794c8cc3da42ba85677dd5ddd4cc9bde168bd88671c909", size: 22312 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "Ninjutsu BB Italic.otf", sha256: "a00162e233efdc0b4ccbd56afff869d6b16a1edeffd988d01d2d84804342ce68", size: 22532 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "Ninjutsu BB Bold.otf", sha256: "a8dda0de495f6b49372c58113542e4c775fbda43bdedb3e204e346de725f5c76", size: 21148 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "Voice Activated BB.otf", sha256: "ef838749548e5966af0d49a5380f58aad5f214237220079d1402a573687848c6", size: 21184 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "Voice Activated BB Italic.otf", sha256: "ca3fdd61e0adac706642cf5ec6a8f48fe11a8a27ec814174ecea746a7c8289ee", size: 21512 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "Voice Activated BB Bold.otf", sha256: "c2788ede6c204f09a0833e5afc241c70acbc2b4b7215dab666bfb2a64413104a", size: 21172 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "Voice Activated BB Bold Italic.otf", sha256: "e8d55accd83d2d74d030e6a7d7bcbda919b8cf0f38c005e77c4fc0067a4533dd", size: 21492 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "华康POP1体W5.ttf", sha256: "466ecb914e8b07c5fe34d1fc2072f0075d15d8bfd365ba3d2ae34761a0db5e41", size: 2206048 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "国祥手写体 常规.ttf", sha256: "55290a19eec0e15c64cebf6edb36a1f0fb32d08d569ed7f2d1c6579dac1689c1", size: 3786480 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "小塚ゴシック Pr6N EL.otf", sha256: "9640d7675c273e7fc8cd4d22d84723197dc901886c78e4842c7116d368dd652e", size: 5036948 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "小塚ゴシック Pr6N L.otf", sha256: "cc900470ba695575926301fea25bae2daf29e89f2acde0ebafe29dc4c278e05e", size: 5415812 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "小塚ゴシック Pr6N R.otf", sha256: "9cfee433616eada15ddba751288430e3b1790a67b67f0c053245acaa8c76f0c0", size: 5423644 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "小塚ゴシック Pr6N M.otf", sha256: "c3d6818545ada53317f5c2ad83221e7636dc865329abd2c0fbcaae597a899466", size: 5474668 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "小塚ゴシック Pr6N B.otf", sha256: "67ccfb61642dbc4fc7de95f19d6e34e1166d333ff62bfd3da51d1faf60db1358", size: 5620584 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "小塚ゴシック Pr6N H.otf", sha256: "ffc24201aec844ef69c3a0dddfaf0780cbe7ced40d34cb5b2213c70c18197215", size: 5779280 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "小塚明朝 Pr6N EL.otf", sha256: "47cbd6c692d2d252b8e365cb55e3b1331735894ec4354b2be8d44af3bebddd79", size: 8158508 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "小塚明朝 Pr6N L.otf", sha256: "9cd6956740d7c68ca28b806041e1ac620e9914962d74996fae0afd06b451c8cd", size: 8136928 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "小塚明朝 Pr6N R.otf", sha256: "63ef233e9f79520f3a3cb8af4736c9d528042c3880b805729d7a6747cf706069", size: 8138124 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "小塚明朝 Pr6N M.otf", sha256: "db98bdef6fce0331c7404c1c3de42cfd93576c3d1774448cde9b8334a7dac17e", size: 8164976 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "小塚明朝 Pr6N B.otf", sha256: "fe7e36b85dba35476a35e6a4aff9cdfbd8a9bbf5720e0614f3f50e1fb13418e4", size: 8221480 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "小塚明朝 Pr6N H.otf", sha256: "d2904e91b956d2c7c790a20579a05db568c517552ad073d730673a8d83778fab", size: 8439488 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "微軟正黑體 Light.ttf", sha256: "4f637b56db5663cca9364cdfec89c548161bf1a88a5e05f333b9b80c15db045b", size: 12864140 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "微軟正黑體.ttf", sha256: "38c2b5a9b5c63203d8cfd3f82dcbfb1e0730d184b7d75447e9c7592b17c8dc48", size: 21341848 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "微軟正黑體 Bold.ttf", sha256: "a280fb0c4ad0adc513e659822835e74d8e0e600d6de1233c92a71dfc90128411", size: 14380952 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "思源黑体 CN ExtraLight.otf", sha256: "4059a1eeb685cc8602ab294164cb3adf974ebab720c49f1caf280781ae26e0c4", size: 7704352 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "思源黑体 CN Light.otf", sha256: "317e53f4b71c757b9c2317354570f03dacae2321cbd6eb3f256c0b71c45610da", size: 8297476 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "思源黑体 CN Normal.otf", sha256: "df5ff3ec41c52fa0bf63239e4ac056bdba0f3ef6510c71ebe4dc3b78cbd2370b", size: 8344108 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "思源黑体 CN Regular.otf", sha256: "14ec9d09dad83098938370be17170a747d63084022b05710e3d34b4ddb359091", size: 8364840 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "思源黑体 CN Medium.otf", sha256: "f748b45d0253b2a9b80315a287daca65874f297122683c9e9eaf2ca16cbc283f", size: 8390148 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "思源黑体 CN Bold Bold.otf", sha256: "97e5eff6dd208ccb814726458c8c7ab4b59327c62b9ee8df3440e7e835209ab9", size: 8608184 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "思源黑体 CN Heavy Bold.otf", sha256: "f178cae1188a31e7f5bdb268da9253b32c893aec56e0977118371aaf4cfc90f6", size: 8785564 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "方正准圆_GBK.ttf", sha256: "fd32235c14e9c5f41af2c2c9f2051d98d14e4d6dae48113fb8d37fcb63f532db", size: 9910468 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "方正行楷_GBK [FZXKK--GBK1-0].ttf", sha256: "352edb4eaeeb2572ece2e85aa0626e97bc09f8b256e54879f15994655ae65357", size: 7733448 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "方正行楷_GBK.ttf", sha256: "2c112e1547f5d434f3716866ca3c4f721e13586fc36f2f056e26ae3526516207", size: 7464952 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "方正隶变_GBK.ttf", sha256: "373c0b1e267077567d0a0ff659969ff871d8b0231e8dfbb2a785bbc8918e029f", size: 14155800 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "瀬戸フォント.ttf", sha256: "af54468357473617a77515436f7dca8f9376690aa514f3a7dbfc36a3b3f8229e", size: 13053768 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "華康POP1體W7.ttf", sha256: "d5a6488af8df3e8070a870a597517896dde6b42fb5f08a90596f5733600af388", size: 5538784 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "華康儷特圓.ttf", sha256: "19ae48d68d65652450cc21b8fb07b1c734ff8a5fc396330add49e6923526c62d", size: 3287928 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "華康漆隸體斜W5.ttf", sha256: "945e2f6e46bb626a6a387c6f28f3280964539ad312736673db32595bd7e85892", size: 8223152 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "華康超特楷體斜.ttf", sha256: "197c0d91386cb932bb67c93ffdb8b0160059cd25366c40283ad54def9c78da4b", size: 9554300 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "華康鋼筆體W2.ttf", sha256: "375d1b2a7193b1b4c7d869a1a6b56685e4d831f12c3f49e5153a1aad907e3050", size: 11294924 },
  // A picture's lines (signs, documents) are lettered in Helvetica Neue, from the same dataset (the operator's pick).
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "Helvetica Neue LT Pro 55 Roman.otf", sha256: "df949d31436f31acc236c7ca97c37f9308ac281f94a6553a461ac32a9773f310", size: 35320 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "Helvetica Neue LT Pro 65 Medium.otf", sha256: "7c8692e9ffe98147a573bfc15e63a6c2fcfb8676711194cd501d358a31a6be8d", size: 42536 },
  { repo: "datasets/mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", file: "Helvetica Neue LT Pro 75 Bold.otf", sha256: "9a5ed335841f575089947e3ee53d064139db6d877ef282a15e1ea20030af583c", size: 36148 },
];

/** Manga OCR AR, the other reader `read` can be asked for (Japanese only, CC BY-NC-SA 4.0); not part of the starter. */
export const MANGA_OCR_AR_FILES: KoharuFile[] = [
  { repo: "muscgab/manga-ocr-ar-experimental", revision: "20208154a8d34dc6e5fc13ba81bc35f0a2f1a26e", file: "config.json", sha256: "692bf989b2e2b37f8c2e99f9f3f8ac0876302749dc5bd74541f14905b906a4ec", size: 230 },
  { repo: "muscgab/manga-ocr-ar-experimental", revision: "20208154a8d34dc6e5fc13ba81bc35f0a2f1a26e", file: "model.safetensors", sha256: "11a599c54919884a6bef61e7070ec40f0a618c8f1ecfa5a6198122e990981d21", size: 522397016 },
  { repo: "muscgab/manga-ocr-ar-experimental", revision: "20208154a8d34dc6e5fc13ba81bc35f0a2f1a26e", file: "vocab.json", sha256: "f3b40a15fbad71338097273d4e6e5c7f45bec339e7e5741ef0abf9c53a519701", size: 47439 },
];

export const KOHARU_ID = "koharu";
/** What Headless Koharu holds on its GPU at most (1.7 GB measured on a 3090 over five manga pages), with room for libtorch's own. */
export const KOHARU_BYTES = 2.5 * 1024 ** 3;

/** The folder of a Headless Koharu repository, relative to the models folder. */
const folder = (repo: string) => `lyrica/huggingface/${repo}`;

/** Whether `rel` (relative to the models folder) is one of Headless Koharu's repositories, which are no model of their own. */
export function isKoharuFolder(rel: string): boolean {
  return [...KOHARU_FILES, ...MANGA_OCR_AR_FILES].some((f) => rel === folder(f.repo));
}

/** The one Headless Koharu model, once every file it needs is in the models folder; else null. */
export function koharuModel(root: string): TextModel | null {
  let size = 0;
  for (const f of KOHARU_FILES) {
    const path = join(root, folder(f.repo), f.file);
    if (!existsSync(path)) return null;
    const st = statSync(path);
    if (st.size !== f.size) return null;
    size += st.size;
  }
  return {
    id: KOHARU_ID,
    kind: "translate",
    server: "koharu",
    format: "safetensors",
    size,
    identity: { basename: "Headless Koharu", sizeLabel: null, finetune: null, baseModels: [] },
    capabilities: { tools: false, vision: false, embedding: false, reasoning: null },
    contextLength: null,
    kvPerToken: null,
    mmproj: null,
    remoteCode: false,
  };
}

export interface KoharuOptions {
  url: string; // e.g. http://koharu:8090
  loadTimeoutMs?: number;
  /** How long a load waits for the server to answer, while it starts again. */
  startMs?: number;
}

const unavailable = (message = "The Headless Koharu server didn't answer.") => new HostError(503, "model_unavailable", message);

/** The Headless Koharu server: it takes one device per process, and exits to let go of it (Docker starts it again). */
export class Koharu implements Backend {
  private readonly o: Required<KoharuOptions>;

  constructor(o: KoharuOptions) {
    this.o = { loadTimeoutMs: 5 * 60_000, startMs: 60_000, ...o };
  }

  private async post(path: string, body: unknown, timeoutMs = 60_000): Promise<Response> {
    try {
      return await fetch(this.o.url + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw unavailable();
    }
  }

  private async ready(): Promise<void> {
    await poll(async () => (await fetch(`${this.o.url}/health`, { signal: AbortSignal.timeout(5_000) })).ok, this.o.startMs, "The Headless Koharu server");
  }

  async load(model: TextModel, at: Option): Promise<void> {
    if (model.id !== KOHARU_ID) throw new HostError(400, "invalid", "That isn't Headless Koharu.");
    const gpu = at.gpus.length ? at.gpus[0] : null;
    // A server already on another device answers 503 and restarts; the second try finds a fresh one.
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.ready();
      const res = await this.post("/load", { gpu }, this.o.loadTimeoutMs);
      if (res.ok) return;
      const answer: any = await res.json().catch(() => null);
      // Its messages are about the device and the models, never a picture's text.
      if (res.status !== 503 || attempt === 1) throw unavailable(typeof answer?.error === "string" ? answer.error : undefined);
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }

  async unload(): Promise<void> {
    const res = await this.post("/unload", {});
    if (!res.ok) throw unavailable();
    // It exits to let go of the GPU: wait until the fresh process answers, so the memory is free.
    await new Promise((r) => setTimeout(r, 500));
    await this.ready();
  }

  url(): string {
    return this.o.url;
  }

  async reset(): Promise<void> {
    await this.unload();
  }
}

/** The starter's id in the image starters' list (API.md, "Starters"). */
export const KOHARU_STARTER = "headless-koharu";
/** What each of its repositories is, for its part's role. */
const ROLES: Record<string, string> = {
  "mayocream/koharu-layout-highres": "detector", "JustANormalTinkerer/hayai-ocr-v2.7-supernova": "reader",
  "mayocream/lama-manga": "clean-up", "mayocream/yuzumarker-fontdetection": "font detection",
  "datasets/mayocream/fonts": "fonts", "PaddlePaddle/PP-OCRv5_server_det_onnx": "picture detector",
  "AEmotionStudio/lama-inpainting": "picture clean-up",
};

/** Whether a file is in the models folder at its pinned size. */
export function koharuFileHere(root: string, f: KoharuFile): boolean {
  try { return statSync(join(root, folder(f.repo), f.file)).size === f.size; } catch { return false; }
}

/**
 * Headless Koharu as an image starter: family Translation, does translate, a part per repository (its weights file,
 * or the fonts' index, the repository's other files counted in its size), each present once all its files are. Installing it downloads
 * the missing files and makes no recipe: the library lists the model once every file is here.
 */
export function koharuStarter(root: string) {
  const repos = [...new Set(KOHARU_FILES.map((f) => f.repo))];
  return {
    id: KOHARU_STARTER, name: "Headless Koharu", family: "Translation", template: "koharu", does: ["translate"], loras: [], defaults: {},
    parts: repos.map((repo) => {
      const files = KOHARU_FILES.filter((f) => f.repo === repo), main = files.find((f) => /\.(safetensors|onnx)$/.test(f.file)) ?? files.find((f) => f.file === "index.json")!;
      return { role: ROLES[repo] ?? "unknown", source: "huggingface", repo, path: main.file, sha256: main.sha256,
        size: files.reduce((n, f) => n + f.size, 0), present: files.every((f) => koharuFileHere(root, f)) };
    }),
  };
}

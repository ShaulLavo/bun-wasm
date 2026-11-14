use std::borrow::Cow;

use sha2::{Digest, Sha256};

const SOURCE_SHA256: &str = "4eeadbd64176685d33641e7b0c57df55235d7aed2c74321a727cb8b148f06f83";
const FACTORY: &str = include_str!("adapters/nitro_repeated_work.inc");
const SCOPE: &str = "      const usedAliases = {};";
const COPY: &str = "          await promises.mkdir(dirname(dst), { recursive: true });\n          await promises.copyFile(src, dst);";

pub(super) fn adapt<'a>(source: &'a str, path: &str) -> Cow<'a, str> {
    if !path.ends_with("/node_modules/nitropack/dist/rollup/index.mjs") {
        return Cow::Borrowed(source);
    }
    if format!("{:x}", Sha256::digest(source.as_bytes())) != SOURCE_SHA256 {
        return Cow::Borrowed(source);
    }
    let replacement = format!(
        "{SCOPE} const _bunwasmWork = ({})(promises);",
        FACTORY.trim_end()
    );
    Cow::Owned(source.replacen(SCOPE, &replacement, 1).replacen(
        COPY,
        "          await _bunwasmWork.mkdir(dirname(dst));\n          await promises.copyFile(src, dst);",
        1,
    ))
}

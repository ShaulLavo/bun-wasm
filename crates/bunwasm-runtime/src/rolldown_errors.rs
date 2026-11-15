use std::borrow::Cow;

use sha2::{Digest, Sha256};

const PATH: &str = "/node_modules/rolldown/dist/shared/binding-BXYS21Tf.mjs";
const DIGEST: &str = "87ce0808ad14e6d75ce2a7a38caa766da88f31569572b6966d19185e4df46cec";

pub(super) fn adapt<'a>(source: &'a str, path: &str) -> Cow<'a, str> {
    if !path.ends_with(PATH) || format!("{:x}", Sha256::digest(source.as_bytes())) != DIGEST {
        return Cow::Borrowed(source);
    }
    let Some(begin) = source.find("return errors.reduce((previous, current) => {") else {
        return Cow::Borrowed(source);
    };
    let Some(end) = source[begin..].find("}, null);") else {
        return Cow::Borrowed(source);
    };
    let mut adapted = source.to_owned();
    adapted.replace_range(
        begin..begin + end + "}, null);".len(),
        "return new AggregateError(errors, \"Native binding load failed\");",
    );
    Cow::Owned(adapted)
}

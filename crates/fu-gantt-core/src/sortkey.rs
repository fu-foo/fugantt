//! Fractional indexing for task order.
//!
//! Rows carry a string key instead of an integer position, so inserting or
//! moving a row is one UPDATE and never renumbers its siblings. The keys sort
//! lexicographically, and there is always room to make a new one between any
//! two existing ones.

const DIGITS: &[u8] = b"abcdefghijklmnopqrstuvwxyz";

/// A key that sorts strictly between `before` and `after`.
///
/// `None` means "no bound": `between(None, None)` is the first key in an empty
/// list, and `between(last, None)` appends.
///
/// # Panics
///
/// Panics in debug builds when `before` is not strictly less than `after`.
pub fn between(before: Option<&str>, after: Option<&str>) -> String {
    debug_assert!(
        match (before, after) {
            (Some(before), Some(after)) => before < after,
            _ => true,
        },
        "sort keys must be given in order"
    );

    midpoint(before.unwrap_or(""), after)
}

/// The shortest key strictly between `a` and `b`, where `""` is the low end
/// and `None` the high end.
fn midpoint(a: &str, b: Option<&str>) -> String {
    if let Some(b) = b {
        // A shared prefix cannot move, so carry it over and split what is left.
        let shared = a
            .chars()
            .chain(std::iter::repeat('a'))
            .zip(b.chars())
            .take_while(|(a, b)| a == b)
            .count();

        if shared > 0 {
            let a_split = byte_at_char(a, shared);
            let b_split = byte_at_char(b, shared);
            return format!(
                "{}{}",
                &b[..b_split],
                midpoint(&a[a_split..], Some(&b[b_split..]))
            );
        }
    }

    let first_a = a.chars().next();
    let first_b = b.and_then(|b| b.chars().next());
    let low = first_a.map_or(0, index_of);
    let high = match b {
        Some(_) => first_b.map_or(0, index_of),
        None => DIGITS.len(),
    };

    // Room for a digit between them: one character is enough.
    if high.saturating_sub(low) > 1 {
        return char::from(DIGITS[(low + high) / 2]).to_string();
    }

    match (b, first_b) {
        // Adjacent digits, but `b` has more to it: borrowing its first character
        // alone already lands below it.
        (Some(b), Some(first)) if b.len() > first.len_utf8() => b[..first.len_utf8()].to_owned(),
        // Otherwise keep `a`'s first character and find room further right.
        _ => {
            let head = first_a.map_or("a", |ch| &a[..ch.len_utf8()]);
            let tail = first_a.map_or("", |ch| &a[ch.len_utf8()..]);
            format!("{head}{}", midpoint(tail, None))
        }
    }
}

fn byte_at_char(text: &str, count: usize) -> usize {
    text.char_indices()
        .nth(count)
        .map_or(text.len(), |(index, _)| index)
}

/// Where a character sits in the alphabet the keys are made of.
///
/// Keys only ever come out of `between`, so they are all `a`–`z` — until a
/// restored backup or an imported file carries something else. Reading that as
/// a position off the end of the alphabet used to overflow, and an overflow in
/// a handler answers with a dropped connection: the browser sits there holding
/// a keystroke that will never come back, which looks exactly like a hung app.
fn index_of(digit: char) -> usize {
    (digit.clamp('a', 'z') as u32 - 'a' as u32) as usize
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_key_sits_in_the_middle_of_the_space() {
        let key = between(None, None);

        assert!(!key.is_empty());
        // Room on both sides is the whole point of not starting at "a".
        assert!(between(None, Some(&key)) < key);
        assert!(between(Some(&key), None) > key);
    }

    #[test]
    fn appending_keeps_ascending() {
        let mut keys: Vec<String> = Vec::new();

        for _ in 0..64 {
            keys.push(between(keys.last().map(String::as_str), None));
        }

        let mut sorted = keys.clone();
        sorted.sort();
        assert_eq!(keys, sorted);
    }

    /// The case that would break an integer position column: inserting into
    /// the same gap over and over.
    #[test]
    fn a_gap_never_runs_out() {
        let low = between(None, None);
        let mut high = between(Some(&low), None);

        for _ in 0..64 {
            let next = between(Some(&low), Some(&high));

            assert!(low < next, "{low} < {next}");
            assert!(next < high, "{next} < {high}");

            high = next;
        }
    }

    #[test]
    fn prepending_keeps_descending() {
        let mut key = between(None, None);

        for _ in 0..64 {
            let next = between(None, Some(&key));

            assert!(next < key, "{next} < {key}");

            key = next;
        }
    }

    /// A key from somewhere else — a restored backup, a hand-written import —
    /// has to produce a key, not take the request down with it.
    #[test]
    fn a_key_outside_the_alphabet_still_answers() {
        assert!(!between(Some("000123"), None).is_empty());
        assert!(!between(Some("ZZZ"), Some("aaa")).is_empty());
        assert!(!between(None, Some("42")).is_empty());
        // Multi-byte UTF-8 keys from hand-edited imports must never slice across
        // a character boundary.
        let mid = between(Some("あ"), Some("い"));
        assert!("あ" < mid.as_str() && mid.as_str() < "い", "{mid}");
        assert!(!between(Some("あa"), Some("あz")).is_empty());
        assert!(!between(None, Some("日本語")).is_empty());
    }

    /// Keys with a shared prefix are the ones a naive midpoint gets wrong.
    #[test]
    fn keys_sharing_a_prefix_still_split() {
        let a = "nn";
        let b = "no";

        let mid = between(Some(a), Some(b));

        assert!(a < mid.as_str() && mid.as_str() < b, "{a} < {mid} < {b}");
    }
}

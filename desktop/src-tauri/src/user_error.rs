//! What to tell the user when a LINE call fails.
//!
//! LINE answers most failures with a code. A few have a meaning the user
//! can act on, and LINE writes its own text for some; the rest become
//! "network" or "LINE had a problem". Codes without a known meaning keep
//! the raw text, which says more than a guess would. The caller logs the
//! raw error, so a problem report still shows what LINE said.

use line_rs::{Error, ErrorCode as C, Rejection};

pub const NETWORK: &str = "เชื่อมต่อ LINE ไม่ได้ ตรวจสอบอินเทอร์เน็ตแล้วลองใหม่";
pub const SERVER: &str = "LINE ขัดข้องชั่วคราว ลองใหม่อีกครั้งภายหลัง";
pub const TOO_OFTEN: &str = "ทำรายการบ่อยเกินไป ลองใหม่อีกครั้งภายหลัง";
pub const SESSION_ENDED: &str = "session หมดอายุ เข้าสู่ระบบใหม่";

/// The text for `e`: [`line_text`] when it holds a line-rs error,
/// otherwise its own text (LAAB's own errors are written for the user).
pub fn text(e: &anyhow::Error) -> String {
    match e.chain().find_map(|c| c.downcast_ref::<Error>()) {
        Some(line) => line_text(line),
        None => e.to_string(),
    }
}

/// LINE refused a request for a reason LAAB has no words for.
pub const REFUSED: &str = "LINE ไม่รับคำขอนี้";

/// The text for a line-rs error.
pub fn line_text(e: &Error) -> String {
    known(e).unwrap_or_else(|| refused(e).unwrap_or_else(|| e.to_string()))
}

/// [`REFUSED`] with the code LINE sent, for a reply LAAB has no words for.
/// The whole reply goes to the log; the code is what the user can quote.
fn refused(e: &Error) -> Option<String> {
    let Error::Request { data, .. } = e else {
        return None;
    };
    let code = match &data["code"] {
        line_rs::Value::Int(n) => Some(n.to_string()),
        v => v.as_str().map(str::to_owned),
    }
    .or_else(|| match e.rejection() {
        Some(Rejection::Rejected { reason, .. }) => Some(reason.name().to_owned()),
        _ => None,
    });
    Some(match code {
        Some(code) => format!("{REFUSED} ({code})"),
        None => REFUSED.into(),
    })
}

fn known(e: &Error) -> Option<String> {
    match e.rejection() {
        Some(Rejection::Message { message, .. }) if !message.trim().is_empty() => return Some(message),
        Some(Rejection::ServerFailure { .. }) => return Some(SERVER.into()),
        _ => {}
    }
    if e.is_auth_dead() {
        return Some(SESSION_ENDED.into());
    }
    if e.is_network() || e.is_timeout() {
        return Some(NETWORK.into());
    }
    let text = match e.error_code() {
        Some(C::MessageDefinedError) => {
            if let Some(reason) = reason(e) {
                return Some(reason);
            }
            SERVER
        }
        Some(C::AbuseBlock) => "LINE จำกัดการใช้งานชั่วคราว เพราะส่งหรือทำรายการมากเกินไป",
        Some(C::ExceedFileMaxSize) => "ไฟล์ใหญ่เกินกว่าที่ LINE รับได้",
        Some(C::ExceedDailyQuota) => "ส่งไฟล์ครบโควตาของวันนี้แล้ว ลองใหม่พรุ่งนี้",
        Some(C::NotSupportSendFile) => "LINE ไม่รองรับการส่งไฟล์ชนิดนี้",
        Some(C::ExternalServiceNotAvailable) => "บริการนี้ใช้ไม่ได้ชั่วคราว ลองใหม่อีกครั้งภายหลัง",
        Some(C::NotAllowedAddContact) => "มีเพื่อนครบจำนวนที่ LINE กำหนดแล้ว",
        Some(C::MustUpgrade) => "LINE ไม่รับเวอร์ชันที่ LAAB ใช้อยู่แล้ว ลองอัปเดต LAAB",
        Some(C::NotAMember) => "คุณไม่ได้เป็นสมาชิกของแชทนี้แล้ว",
        Some(C::InvalidMid) => "ไม่พบผู้ใช้หรือแชทนี้",
        _ if e.is_rate_limited() => TOO_OFTEN,
        _ if e.is_server() => SERVER,
        _ => return None,
    };
    Some(text.into())
}

/// The text LINE wrote for the user in a `TalkException`'s `reason`.
fn reason(e: &Error) -> Option<String> {
    let Error::Request { data, .. } = e else {
        return None;
    };
    data["reason"]
        .as_str()
        .map(str::trim)
        .filter(|r| !r.is_empty())
        .map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;
    use line_rs::tv;

    fn talk(data: line_rs::Value) -> Error {
        Error::Request {
            method: "sendMessage".into(),
            path: "/S4".into(),
            data,
        }
    }

    #[test]
    fn known_codes_read_as_what_happened() {
        assert_eq!(line_text(&talk(tv!({"code": "NOT_A_MEMBER"}))), "คุณไม่ได้เป็นสมาชิกของแชทนี้แล้ว");
        assert_eq!(line_text(&talk(tv!({"code": 10}))), "คุณไม่ได้เป็นสมาชิกของแชทนี้แล้ว");
        assert_eq!(line_text(&talk(tv!({"code": "EXCEED_FILE_MAX_SIZE"}))), "ไฟล์ใหญ่เกินกว่าที่ LINE รับได้");
        assert_eq!(line_text(&talk(tv!({"code": "INTERNAL_ERROR"}))), SERVER);
        assert_eq!(line_text(&talk(tv!({"code": "EXCESSIVE_ACCESS"}))), TOO_OFTEN);
        assert!(line_text(&talk(tv!({"code": "ABUSE_BLOCK"}))).contains("จำกัดการใช้งาน"));
        assert_eq!(line_text(&talk(tv!({"code": "NOT_AUTHORIZED_DEVICE"}))), SESSION_ENDED);
        assert_eq!(line_text(&Error::internal("TimeoutError", "timed out")), NETWORK);
    }

    #[test]
    fn line_s_own_words_are_shown_as_they_are() {
        let defined = talk(tv!({"code": "MESSAGE_DEFINED_ERROR", "reason": "ลองใหม่ภายหลัง"}));
        assert_eq!(line_text(&defined), "ลองใหม่ภายหลัง");
        assert_eq!(line_text(&talk(tv!({"code": "MESSAGE_DEFINED_ERROR", "reason": " "}))), SERVER);
        let relation = Error::Request {
            method: "findContactBySearchIdOrTicketV3".into(),
            path: "/RE4".into(),
            data: tv!({"message": "Not now."}),
        };
        assert_eq!(line_text(&relation), "Not now.");
    }

    #[test]
    fn other_codes_read_as_refused_with_the_code() {
        assert_eq!(
            line_text(&talk(tv!({"code": "ILLEGAL_ARGUMENT", "reason": "bad request"}))),
            "LINE ไม่รับคำขอนี้ (ILLEGAL_ARGUMENT)"
        );
        assert_eq!(line_text(&talk(tv!({"code": 9999}))), "LINE ไม่รับคำขอนี้ (9999)");
        assert_eq!(line_text(&talk(tv!({"reason": "x"}))), REFUSED);
        let relation = Error::Request {
            method: "addFriendByMid".into(),
            path: "/RE4".into(),
            data: tv!({"rejectionReason": "MALFORMED_REQUEST"}),
        };
        assert_eq!(line_text(&relation), "LINE ไม่รับคำขอนี้ (MALFORMED_REQUEST)");
    }

    #[test]
    fn laab_s_own_errors_keep_their_text() {
        assert_eq!(text(&anyhow::anyhow!("ไม่พบผู้ใช้")), "ไม่พบผู้ใช้");
        let wrapped = anyhow::Error::from(talk(tv!({"code": "NOT_A_MEMBER"}))).context("leaving the group");
        assert_eq!(text(&wrapped), "คุณไม่ได้เป็นสมาชิกของแชทนี้แล้ว");
    }
}

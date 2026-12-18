use cosmwasm_std::{
    entry_point, from_json, to_json_binary, to_json_vec, Binary, Deps, DepsMut, Env, MessageInfo, Response,
    StdError, StdResult,
};
use serde::{Deserialize, Serialize};

const PREFIX: &[u8] = b"seal:";

#[derive(Serialize, Deserialize)]
pub struct SealRecord {
    pub sender: String,
    pub timestamp: u64,
}

#[derive(Serialize, Deserialize)]
pub struct InstantiateMsg {}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecuteMsg {
    Seal { hash: String },
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueryMsg {
    Verify { hash: String },
    VerifySender { hash: String, sender: String },
}

#[derive(Serialize, Deserialize)]
pub struct SealResponse {
    pub sealed: bool,
    pub sender: Option<String>,
    pub timestamp: Option<u64>,
}

fn normalize_hash(hash: &str) -> StdResult<String> {
    let trimmed = hash.trim();
    let stripped = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed)
        .to_ascii_lowercase();
    if stripped.len() != 64 || !stripped.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(StdError::generic_err("hash must be 32-byte hex (64 hex chars)"));
    }
    Ok(stripped)
}

fn storage_key(hash: &str) -> Vec<u8> {
    let mut key = PREFIX.to_vec();
    key.extend_from_slice(hash.as_bytes());
    key
}

#[entry_point]
pub fn instantiate(
    _deps: DepsMut,
    _env: Env,
    _info: MessageInfo,
    _msg: InstantiateMsg,
) -> StdResult<Response> {
    Ok(Response::new().add_attribute("action", "instantiate"))
}

#[entry_point]
pub fn execute(deps: DepsMut, env: Env, info: MessageInfo, msg: ExecuteMsg) -> StdResult<Response> {
    match msg {
        ExecuteMsg::Seal { hash } => seal(deps, env, info, hash),
    }
}

/// Record a seal. First writer wins: a hash that is already sealed is rejected
/// so another wallet can never replace the original sender attestation. This
/// mirrors whispmark_sealed.sol's `require(!_seals[pngHash].exists, "already sealed")`.
fn seal(deps: DepsMut, env: Env, info: MessageInfo, hash: String) -> StdResult<Response> {
    let hash = normalize_hash(&hash)?;
    let key = storage_key(&hash);
    if deps.storage.get(&key).is_some() {
        return Err(StdError::generic_err("already sealed"));
    }
    let record = SealRecord {
        sender: info.sender.to_string(),
        timestamp: env.block.time.seconds(),
    };
    deps.storage.set(&key, &to_json_vec(&record)?);
    Ok(Response::new()
        .add_attribute("sealed", "true")
        .add_attribute("sender", record.sender)
        .add_attribute("hash", hash))
}

#[entry_point]
pub fn query(deps: Deps, _env: Env, msg: QueryMsg) -> StdResult<Binary> {
    match msg {
        QueryMsg::Verify { hash } => to_json_binary(&verify(deps, hash)?),
        QueryMsg::VerifySender { hash, sender } => to_json_binary(&verify_sender(deps, hash, sender)?),
    }
}

fn verify(deps: Deps, hash: String) -> StdResult<SealResponse> {
    let hash = normalize_hash(&hash)?;
    match deps.storage.get(&storage_key(&hash)) {
        Some(raw) => {
            let record: SealRecord = from_json(&raw)?;
            Ok(SealResponse {
                sealed: true,
                sender: Some(record.sender),
                timestamp: Some(record.timestamp),
            })
        }
        None => Ok(SealResponse {
            sealed: false,
            sender: None,
            timestamp: None,
        }),
    }
}

fn verify_sender(deps: Deps, hash: String, sender: String) -> StdResult<bool> {
    let hash = normalize_hash(&hash)?;
    match deps.storage.get(&storage_key(&hash)) {
        Some(raw) => {
            let record: SealRecord = from_json(&raw)?;
            Ok(record.sender.eq_ignore_ascii_case(sender.trim()))
        }
        None => Ok(false),
    }
}

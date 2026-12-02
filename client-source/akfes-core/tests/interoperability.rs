use akfes_core::{crypto::{aead::decrypt_aes_gcm_with_aad, kdf::derive_directional_chains,
    prekey::derive_prekey_session_key, x25519::X25519KeyPair}, RatchetState};
use akfes_core::types::{Nonce, RootKey};

#[test]
fn web_ios_rust_share_session_chain_and_ciphertext() {
    let v: serde_json::Value = serde_json::from_str(include_str!("../../client/src/interop-vectors.json")).unwrap();
    let a=X25519KeyPair::from_secret_bytes([1;32]);
    let b=X25519KeyPair::from_secret_bytes([2;32]);
    let s=X25519KeyPair::from_secret_bytes([3;32]);
    let o=X25519KeyPair::from_secret_bytes([4;32]);
    let e=X25519KeyPair::from_secret_bytes([5;32]);
    let root=derive_prekey_session_key(&[a.dh(&s.public_key_bytes()).unwrap(),e.dh(&b.public_key_bytes()).unwrap(),
        e.dh(&s.public_key_bytes()).unwrap(),e.dh(&o.public_key_bytes()).unwrap()],"11111111-1111-4111-8111-111111111111").unwrap();
    assert_eq!(hex::encode(root),v["root"].as_str().unwrap());
    let (send,recv)=derive_directional_chains(&root,"11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222","33333333-3333-4333-8333-333333333333").unwrap();
    assert_eq!(hex::encode(send),v["sendChain"].as_str().unwrap());
    let mut state=RatchetState::from_root_key(RootKey(root));
    state.initialize_send_chain(send);
    state.initialize_recv_chain(recv);
    let (key,_)=state.next_send_key().unwrap();
    assert_eq!(hex::encode(key.0),v["messageKey"].as_str().unwrap());
    let ciphertext=hex::decode(v["ciphertextHex"].as_str().unwrap()).unwrap();
    let plain=decrypt_aes_gcm_with_aad(&ciphertext,&Nonce([7;12]),&key.0,v["aad"].as_str().unwrap().as_bytes()).unwrap();
    assert_eq!(String::from_utf8(plain).unwrap(),v["plaintext"].as_str().unwrap());
    let file = hex::decode(v["fileCiphertextHex"].as_str().unwrap()).unwrap();
    let plain = decrypt_aes_gcm_with_aad(&file,&Nonce([9;12]),&[8;32],b"").unwrap();
    assert_eq!(String::from_utf8(plain).unwrap(),v["filePlaintext"].as_str().unwrap());
}

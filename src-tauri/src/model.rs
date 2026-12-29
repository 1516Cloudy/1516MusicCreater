use reqwest::{Client, Url, redirect::Policy};
use serde_json::{Value, json};
use std::time::Duration;

fn model_url(address: &str) -> Result<Url, String> {
    let url = Url::parse(address).map_err(|_| "模型地址无效。")?;
    let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    if !(url.scheme() == "https" || (url.scheme() == "http" && local))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.path().ends_with("/chat/completions")
    {
        return Err("请选择 HTTPS 或本机的 Chat Completions 接口。".into());
    }
    Ok(url)
}

#[tauri::command]
pub async fn compose_music(
    address: String,
    model: String,
    key: String,
    content: String,
) -> Result<String, String> {
    let url = model_url(&address)?;
    if model.trim().is_empty() || model.len() > 512 || key.len() > 4096 || content.len() > 24000 {
        return Err("请检查模型名、密钥和创作描述的长度。".into());
    }
    let client = Client::builder()
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(90))
        .build()
        .map_err(|_| "模型连接初始化失败。")?;
    let mut request = client.post(url).json(&json!({
        "model":model, "messages":[{"role":"user", "content":content}], "stream":false
    }));
    if !key.is_empty() {
        request = request.bearer_auth(key);
    }
    let mut response = request.send().await.map_err(|e| {
        if e.is_timeout() {
            "模型请求超时，请稍后重试。"
        } else {
            "无法连接模型，请检查服务地址和网络。"
        }
    })?;
    match response.status().as_u16() {
        200..=299 => (),
        401 | 403 => return Err("模型拒绝访问，请检查密钥和权限。".into()),
        429 => return Err("模型请求受限，请检查额度或稍后重试。".into()),
        code => return Err(format!("模型服务返回 {code}，请检查地址和模型名称。")),
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "未收到完整的模型回答。")?
    {
        if body.len() + chunk.len() > 1024 * 1024 {
            return Err("模型回答过长，请缩短后重试。".into());
        }
        body.extend_from_slice(&chunk);
    }
    let data: Value = serde_json::from_slice(&body).map_err(|_| "模型没有返回 JSON。")?;
    data.pointer("/choices/0/message/content")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| "模型回答中没有找到乐谱。".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::thread;
    use std::time::Instant;

    fn loopback_request(
        key: &str,
        status: &str,
        headers: &str,
        body: &str,
    ) -> Result<String, String> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let url = format!(
            "http://{}/v1/chat/completions",
            listener.local_addr().unwrap()
        );
        let reply = format!(
            "HTTP/1.1 {status}\r\n{headers}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let server = thread::spawn(move || {
            listener.set_nonblocking(true).unwrap();
            let deadline = Instant::now() + Duration::from_secs(5);
            let mut socket = loop {
                match listener.accept() {
                    Ok((socket, _)) => break socket,
                    Err(e)
                        if e.kind() == std::io::ErrorKind::WouldBlock
                            && Instant::now() < deadline =>
                    {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(e) => panic!("loopback accept failed: {e}"),
                }
            };
            // A client that follows the redirect will get a connection error, never a 302.
            drop(listener);
            socket.set_nonblocking(false).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut reader = BufReader::new(&socket);
            let mut lines = reader.by_ref().lines();
            assert_eq!(
                lines.next().unwrap().unwrap(),
                "POST /v1/chat/completions HTTP/1.1"
            );
            let mut length = None;
            let mut auth = None;
            for line in lines {
                let line = line.unwrap();
                if line.is_empty() {
                    break;
                }
                let (name, value) = line.split_once(':').unwrap();
                match name.to_ascii_lowercase().as_str() {
                    "content-length" => length = Some(value.trim().parse::<usize>().unwrap()),
                    "authorization" => auth = Some(value.trim().to_owned()),
                    _ => {}
                }
            }
            let mut payload = vec![0; length.unwrap()];
            reader.read_exact(&mut payload).unwrap();
            socket.write_all(reply.as_bytes()).unwrap();
            (auth, serde_json::from_slice::<Value>(&payload).unwrap())
        });
        let result = tauri::async_runtime::block_on(compose_music(
            url,
            "test-model".into(),
            key.into(),
            "一段钢琴曲".into(),
        ));
        let (auth, payload) = server.join().unwrap();
        assert_eq!(auth, (!key.is_empty()).then(|| format!("Bearer {key}")));
        assert_eq!(
            payload,
            json!({
                "model": "test-model", "stream": false,
                "messages": [{"role": "user", "content": "一段钢琴曲"}]
            })
        );
        result
    }

    #[test]
    fn loopback_extracts_score_without_an_api_key() {
        let score = r#"{"title":"钢琴曲"}"#;
        let body = json!({"choices": [{"message": {"content": score}}]});
        assert_eq!(
            loopback_request("", "200 OK", "", &body.to_string()).unwrap(),
            score
        );
    }

    #[test]
    fn loopback_rejects_redirects() {
        let error =
            loopback_request("test-key", "302 Found", "Location: /redirect\r\n", "").unwrap_err();
        assert!(error.contains("302"), "{error}");
    }

    #[test]
    fn loopback_unauthorized_never_echoes_credentials() {
        let key = "private-test-key";
        let body = json!({"error": format!("Invalid token: {key}")});
        let error = loopback_request(key, "401 Unauthorized", "", &body.to_string()).unwrap_err();
        assert!(!error.contains(key));
        assert_eq!(error, "模型拒绝访问，请检查密钥和权限。");
    }

    #[test]
    fn limits_model_requests_to_configured_endpoints() {
        for base in [
            "https://example.org/v1",
            "http://127.0.0.1:11434/v1",
            "http://[::1]:9090",
        ] {
            assert!(model_url(&format!("{base}/chat/completions")).is_ok());
        }
        for value in [
            "http://example.org/chat/completions",
            "https://x:secret@example.org/chat/completions",
            "file:///chat/completions",
            "https://example.org/chat/completions?secret",
            "https://example.org/other",
        ] {
            assert!(model_url(value).is_err());
        }
    }
}

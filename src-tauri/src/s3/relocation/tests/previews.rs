use super::*;

#[tokio::test]
async fn preview_rejects_a_replacement_even_if_the_provider_ignored_if_match() {
    let mut get = step("GET /source/file", 200, "data");
    get.response.headers_mut().insert("etag", "\"changed\"");
    let mock = script(vec![head("HEAD /source/file", "\"original\""), get]);
    let result = mock.client().read_object_preview("source", "file", 4).await;
    assert!(result.unwrap_err().to_string().contains("changed"));
    mock.assert_finished();
}

#[tokio::test]
async fn previews_bound_a_provider_that_ignores_range() {
    let mut get = step("GET /source/file", 200, "data");
    get.headers = vec![("range", "bytes=0-1"), ("if-match", "\"original\"")];
    let mock = script(vec![head("HEAD /source/file", "\"original\""), get]);
    let result = mock
        .client()
        .read_object_preview("source", "file", 2)
        .await
        .unwrap();
    assert_eq!(result.body_b64, "ZGE=");
    assert_eq!(result.size, 4);
    assert!(!result.complete);
    mock.assert_finished();
}

#[tokio::test]
async fn previews_skip_empty_and_oversized_media_even_with_a_huge_budget() {
    for size in ["0", "33554433"] {
        let mut info = head("HEAD /source/file", "\"original\"");
        info.response.headers_mut().insert("content-length", size);
        info.response
            .headers_mut()
            .insert("content-type", "video/mp4");
        let mock = script(vec![info]);
        let result = mock
            .client()
            .read_object_preview("source", "file", u64::MAX)
            .await
            .unwrap();
        assert_eq!(result.complete, size == "0");
        assert!(result.body_b64.is_empty());
        mock.assert_finished();
    }
}

#[tokio::test]
async fn presigning_uses_the_requested_lifetime_and_never_fetches_the_file() {
    let mock = script(vec![]);
    let client = mock.client();
    let signed = client
        .presign_get("source", "folder/key #1", 42)
        .await
        .unwrap();
    let url = url::Url::parse(&signed).unwrap();
    assert!(url
        .query_pairs()
        .any(|(key, value)| key == "X-Amz-Expires" && value == "42"));
    assert!(url.path().ends_with("/folder/key%20%231"));
    for lifetime in [0, 604_801] {
        assert!(client
            .presign_get("source", "file", lifetime)
            .await
            .is_err());
    }
    mock.assert_finished();
}

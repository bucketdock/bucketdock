use super::*;

#[tokio::test]
async fn browser_listing_follows_the_opaque_cursor_and_keeps_absolute_keys() {
    let s3 = script(vec![
        step(
            "GET /source/?delimiter=%2F",
            200,
            r#"<ListBucketResult>
                <IsTruncated>true</IsTruncated>
                <NextContinuationToken>page+/=</NextContinuationToken>
                <CommonPrefixes><Prefix>photos/</Prefix></CommonPrefixes>
                <CommonPrefixes><Prefix>photos/2025/</Prefix></CommonPrefixes>
            </ListBucketResult>"#,
        ),
        step(
            "GET /source/?continuation-token=page%2B%2F%3D",
            200,
            r#"<ListBucketResult>
                <IsTruncated>false</IsTruncated>
                <Contents><Key>photos/file</Key><Size>5</Size></Contents>
            </ListBucketResult>"#,
        ),
    ]);
    let client = s3.client();
    let first = client
        .list_objects("source", "photos/", None)
        .await
        .unwrap();
    assert_eq!(first.folders, ["photos/2025/"]);
    assert_eq!(first.next_continuation_token.as_deref(), Some("page+/="));
    let last = client
        .list_objects("source", "photos/", first.next_continuation_token)
        .await
        .unwrap();
    assert_eq!(last.files[0].key, "photos/file");
    assert!(last.next_continuation_token.is_none());
    s3.assert_finished();
}

#[tokio::test]
async fn browser_listing_rejects_a_page_for_the_wrong_folder() {
    for body in [
        "<ListBucketResult><Contents><Key>wrong/x</Key></Contents></ListBucketResult>",
        "<ListBucketResult><CommonPrefixes><Prefix>wrong/</Prefix></CommonPrefixes></ListBucketResult>",
    ] {
        let s3 = script(vec![step("GET /source/", 200, body)]);
        let result = s3.client().list_objects("source", "photos/", None).await;
        assert!(result.unwrap_err().to_string().contains("outside"));
        s3.assert_finished();
    }
}

#[tokio::test]
async fn browser_listing_rejects_truncation_without_a_new_cursor() {
    for body in [
        "<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>",
        "<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>old</NextContinuationToken></ListBucketResult>",
    ] {
        let s3 = script(vec![step("GET /source/", 200, body)]);
        let result = s3.client().list_objects("source", "", Some("old".into())).await;
        assert!(result.unwrap_err().to_string().contains("continuation token"));
        s3.assert_finished();
    }
}

const FIRST: &str = "<ListBucketResult>
    <IsTruncated>true</IsTruncated>
    <NextContinuationToken>first</NextContinuationToken>
</ListBucketResult>";

#[tokio::test]
async fn recursive_listing_rejects_a_later_page_outside_the_selected_folder() {
    let mock = script(vec![
        step("GET /source/", 200, FIRST),
        step(
            "GET /source/?continuation-token=first",
            200,
            "<ListBucketResult><Contents><Key>wrong/file</Key></Contents></ListBucketResult>",
        ),
    ]);
    let result = mock.client().list_all_keys("source", "old/").await;
    assert!(result.unwrap_err().to_string().contains("outside"));
    mock.assert_finished();
}

#[tokio::test]
async fn recursive_listing_stops_on_a_cycle_of_continuation_tokens() {
    let second = "<ListBucketResult>
        <IsTruncated>true</IsTruncated>
        <NextContinuationToken>second</NextContinuationToken>
    </ListBucketResult>";
    let mock = script(vec![
        step("GET /source/", 200, FIRST),
        step("GET /source/?continuation-token=first", 200, second),
        step("GET /source/?continuation-token=second", 200, FIRST),
    ]);
    let result = mock.client().list_all_keys("source", "old/").await;
    assert!(result
        .unwrap_err()
        .to_string()
        .contains("continuation token"));
    mock.assert_finished();
}

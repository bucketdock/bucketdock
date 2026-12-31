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
async fn browsing_and_search_reject_truncation_without_a_new_cursor() {
    for body in [
        "<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>",
        "<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>old</NextContinuationToken></ListBucketResult>",
    ] {
        let s3 = script(vec![
            step("GET /source/?continuation-token=old", 200, body),
            step("GET /source/?continuation-token=old", 200, body),
        ]);
        let client = s3.client();
        let cursor = Some("old".to_string());
        let listing = client.list_objects("source", "", cursor.clone()).await;
        let search = client.search_objects("source", "", "a", cursor).await;
        for error in [listing.unwrap_err(), search.unwrap_err()] {
            assert!(error.to_string().contains("continuation token"));
        }
        s3.assert_finished();
    }
}

const FIRST: &str = "<ListBucketResult>
    <IsTruncated>true</IsTruncated>
    <NextContinuationToken>first</NextContinuationToken>
</ListBucketResult>";

#[tokio::test]
async fn search_follows_empty_pages_and_matches_only_paths_relative_to_the_prefix() {
    let mut first = step(
        "GET /source/?prefix=photos%2F",
        200,
        r#"<ListBucketResult>
            <IsTruncated>true</IsTruncated>
            <NextContinuationToken>page+/=</NextContinuationToken>
            <Contents><Key>photos/one.jpg</Key></Contents>
            <Contents><Key>photos/photos/</Key></Contents>
        </ListBucketResult>"#,
    );
    first.absent_query_params = &["delimiter", "continuation-token"];
    let mut second = step(
        "GET /source/?continuation-token=page%2B%2F%3D",
        200,
        r#"<ListBucketResult>
            <IsTruncated>false</IsTruncated>
            <Contents><Key>photos/year/PHOTOS/day.jpg</Key><Size>42</Size><ETag>"v1"</ETag></Contents>
        </ListBucketResult>"#,
    );
    second.absent_query_params = &["delimiter"];
    let mock = script(vec![first, second]);
    let client = mock.client();
    let page = client
        .search_objects("source", "photos/", " photos ", None)
        .await
        .unwrap();
    assert_eq!(page.scanned, 2);
    assert!(page.files.is_empty());
    assert_eq!(page.next_continuation_token.as_deref(), Some("page+/="));

    let last = client
        .search_objects(
            "source",
            "photos/",
            " photos ",
            page.next_continuation_token,
        )
        .await
        .unwrap();
    assert_eq!(last.scanned, 1);
    assert_eq!(last.files.len(), 1);
    assert_eq!(last.files[0].key, "photos/year/PHOTOS/day.jpg");
    assert_eq!(last.files[0].size, 42);
    assert_eq!(last.files[0].etag.as_deref(), Some("v1"));
    assert!(last.next_continuation_token.is_none());
    mock.assert_finished();
}

#[tokio::test]
async fn search_from_root_matches_unicode_filenames_at_any_depth() {
    let mock = script(vec![step(
        "GET /source/?list-type=2",
        200,
        r#"<ListBucketResult>
            <Contents><Key>RÉSUMÉ.pdf</Key></Contents>
            <Contents><Key>dossiers/été/résumé.pdf</Key></Contents>
            <Contents><Key>dossiers/été/notes.pdf</Key></Contents>
        </ListBucketResult>"#,
    )]);
    let result = mock
        .client()
        .search_objects("source", "", "Résumé", None)
        .await
        .unwrap();
    assert_eq!(result.scanned, 3);
    assert_eq!(result.files.len(), 2);
    assert_eq!(result.files[0].key, "RÉSUMÉ.pdf");
    assert_eq!(result.files[1].key, "dossiers/été/résumé.pdf");
    mock.assert_finished();
}

#[tokio::test]
async fn search_rejects_blank_queries_before_listing() {
    let mock = script(vec![]);
    let result = mock.client().search_objects("source", "", "  ", None).await;
    assert!(result.is_err());
    mock.assert_finished();
}

#[tokio::test]
async fn search_rejects_objects_outside_its_prefix_even_when_they_do_not_match() {
    let mock = script(vec![step(
        "GET /source/",
        200,
        "<ListBucketResult><Contents><Key>x</Key></Contents></ListBucketResult>",
    )]);
    let result = mock
        .client()
        .search_objects("source", "photos/", "dog", None)
        .await;
    assert!(result.unwrap_err().to_string().contains("outside"));
    mock.assert_finished();
}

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

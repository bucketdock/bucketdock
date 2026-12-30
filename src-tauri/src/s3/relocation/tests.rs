//! Run the AWS SDK against an in-memory, ordered script. Any unexpected
//! request (including an extra LIST or an unconditional DELETE) fails the test.
use super::{ObjectTransfer, S3Client, TransferMode};
use aws_sdk_s3::config::{Credentials, Region, RequestChecksumCalculation};
use aws_sdk_s3::primitives::ByteStream;
use aws_smithy_runtime_api::client::http::{
    http_client_fn, HttpConnector, HttpConnectorFuture, SharedHttpConnector,
};
use aws_smithy_runtime_api::client::orchestrator::{HttpRequest, HttpResponse};
use aws_smithy_types::body::SdkBody;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

#[derive(Debug)]
struct Step {
    route: &'static str,
    headers: Vec<(&'static str, &'static str)>,
    pause: Option<tokio::sync::oneshot::Sender<()>>,
    xml_fragments: Vec<&'static str>,
    payload: Option<&'static [u8]>,
    response: HttpResponse,
}

fn step(route: &'static str, status: u16, body: &'static str) -> Step {
    Step {
        route,
        headers: Vec::new(),
        pause: None,
        payload: None,
        xml_fragments: vec![],
        response: HttpResponse::new(status.try_into().unwrap(), SdkBody::from(body)),
    }
}

#[derive(Clone, Debug)]
struct Script(Arc<Mutex<VecDeque<Step>>>);

impl HttpConnector for Script {
    fn call(&self, request: HttpRequest) -> HttpConnectorFuture {
        let url = url::Url::parse(request.uri()).unwrap();
        let route = format!("{} {}", request.method(), url.path());
        let next = self
            .0
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| panic!("Unexpected request {route}"));
        // A multipart abort and an object deletion share the same path.
        // The upload ID is what makes the former safe.
        if let Some((path, query)) = next.route.split_once('?') {
            assert_eq!(route, path);
            assert!(url
                .query()
                .unwrap_or_default()
                .split('&')
                .any(|q| q == query));
        } else {
            assert_eq!(route, next.route);
        }
        for (name, expected) in next.headers {
            assert_eq!(
                request.headers().get(name),
                Some(expected),
                "{route} {name}"
            );
        }
        HttpConnectorFuture::new(async move {
            if next.payload.is_some() || !next.xml_fragments.is_empty() {
                let body = ByteStream::new(request.into_body())
                    .collect()
                    .await
                    .unwrap();
                let bytes = body.into_bytes();
                if let Some(payload) = next.payload {
                    assert_eq!(bytes.as_ref(), payload);
                }
                for fragment in next.xml_fragments {
                    let xml = std::str::from_utf8(&bytes).unwrap();
                    assert!(xml.contains(fragment), "Missing {fragment} in {xml}");
                }
            }
            if let Some(notify) = next.pause {
                notify.send(()).unwrap();
                std::future::pending::<()>().await;
            }
            Ok(next.response)
        })
    }
}

impl Script {
    fn client(&self) -> S3Client {
        let connector = SharedHttpConnector::new(self.clone());
        let config = aws_sdk_s3::Config::builder()
            .behavior_version_latest()
            .credentials_provider(Credentials::new("test", "example", None, None, "test"))
            .region(Region::new("us-east-1"))
            .endpoint_url("https://s3.invalid")
            .force_path_style(true)
            .request_checksum_calculation(RequestChecksumCalculation::WhenRequired)
            .http_client(http_client_fn(move |_, _| connector.clone()))
            .build();
        S3Client {
            client: aws_sdk_s3::Client::from_conf(config),
        }
    }

    fn assert_finished(&self) {
        let remaining = self.0.lock().unwrap();
        assert!(
            remaining.is_empty(),
            "Missing request {:?}",
            remaining.front()
        );
    }
}

fn script(steps: Vec<Step>) -> Script {
    Script(Arc::new(Mutex::new(steps.into())))
}

const HEADERS: &[(&str, &str)] = &[
    ("content-type", "text/plain"),
    ("cache-control", "max-age=300"),
    ("content-disposition", "inline"),
    ("content-encoding", "identity"),
    ("content-language", "en"),
    ("x-amz-meta-owner", "test"),
];

fn head(route: &'static str, tag: &'static str) -> Step {
    let mut result = step(route, 200, "");
    let headers = result.response.headers_mut();
    headers.insert("etag", tag);
    headers.insert("content-length", "4");
    for &(name, value) in HEADERS {
        headers.insert(name, value);
    }
    result
}

fn empty_target(route: &'static str) -> Step {
    step(
        route,
        200,
        "<ListBucketResult><KeyCount>0</KeyCount></ListBucketResult>",
    )
}

fn listing() -> Step {
    step(
        "GET /source/",
        200,
        r#"<ListBucketResult>
            <IsTruncated>false</IsTruncated>
            <Contents><Key>old/a</Key><ETag>"src"</ETag><Size>4</Size></Contents>
            <Contents><Key>old/b</Key><ETag>"src-b"</ETag><Size>4</Size></Contents>
        </ListBucketResult>"#,
    )
}

async fn rename(steps: Vec<Step>) -> crate::error::Result<u64> {
    let s3 = script(steps);
    let result = s3.client().rename_prefix("source", "old/", "new/").await;
    s3.assert_finished();
    result
}

fn copy(route: &'static str, source: &'static str, tag: &'static str) -> Step {
    let mut copy = step(
        route,
        200,
        r#"<CopyObjectResult><ETag>"dst"</ETag></CopyObjectResult>"#,
    );
    copy.headers = vec![
        ("x-amz-copy-source", source),
        ("x-amz-copy-source-if-match", tag),
        ("if-none-match", "*"),
    ];
    copy
}

fn through_first_copy() -> Vec<Step> {
    vec![
        listing(),
        empty_target("GET /source/"),
        step("HEAD /source/new/a", 404, ""),
        head("HEAD /source/old/a", "\"src\""),
        step("HEAD /source/new/b", 404, ""),
        head("HEAD /source/old/b", "\"src-b\""),
        copy("PUT /source/new/a", "source/old/a", "\"src\""),
        head("HEAD /source/new/a", "\"dst\""),
    ]
}

fn verified_copies() -> Vec<Step> {
    let mut steps = through_first_copy();
    steps.extend([
        copy("PUT /source/new/b", "source/old/b", "\"src-b\""),
        head("HEAD /source/new/b", "\"dst\""),
    ]);
    steps
}

fn delete(route: &'static str, tag: &'static str, status: u16) -> Step {
    let mut request = step(route, status, "");
    request.headers = vec![("if-match", tag)];
    request
}

fn through_cleanup(last_status: u16) -> Vec<Step> {
    let mut steps = verified_copies();
    steps.extend([
        head("HEAD /source/new/a", "\"dst\""),
        head("HEAD /source/old/a", "\"src\""),
        delete("DELETE /source/old/a", "\"src\"", 204),
        head("HEAD /source/new/b", "\"dst\""),
        head("HEAD /source/old/b", "\"src-b\""),
        delete("DELETE /source/old/b", "\"src-b\"", last_status),
    ]);
    steps
}

#[tokio::test]
async fn rename_deletes_only_original_manifest_keys_with_exact_conditions() {
    // A later arrival under old/ must survive. No cleanup LIST or prefix
    // delete is permitted after the first snapshot.
    assert_eq!(rename(through_cleanup(204)).await.unwrap(), 2);
}

#[tokio::test]
async fn source_changed_since_listing_prevents_any_copy() {
    let err = rename(vec![
        listing(),
        empty_target("GET /source/"),
        step("HEAD /source/new/a", 404, ""),
        head("HEAD /source/old/a", "\"changed\""),
    ])
    .await
    .unwrap_err();
    assert!(err.to_string().contains("Source changed"), "{err}");
}

#[tokio::test]
async fn existing_second_destination_prevents_any_copy() {
    let err = rename(vec![
        listing(),
        empty_target("GET /source/"),
        step("HEAD /source/new/a", 404, ""),
        head("HEAD /source/old/a", "\"src\""),
        head("HEAD /source/new/b", "\"existing\""),
    ])
    .await
    .unwrap_err();
    assert!(err.to_string().contains("new/b"), "{err}");
}

#[tokio::test]
async fn failed_second_copy_does_not_remove_the_first_source() {
    let mut steps = through_first_copy();
    steps.push(step("PUT /source/new/b", 412, ""));
    let err = rename(steps).await.unwrap_err();
    assert!(err
        .to_string()
        .contains("Verified 1 of 2 copies. All originals retained."));
}

#[tokio::test]
async fn replaced_destination_after_verification_stops_cleanup() {
    let mut steps = verified_copies();
    steps.push(head("HEAD /source/new/a", "\"replacement\""));
    let err = rename(steps).await.unwrap_err();
    assert!(err.to_string().contains("Removed 0"), "{err}");
}

#[tokio::test]
async fn same_etag_but_changed_source_metadata_stops_cleanup() {
    let mut steps = verified_copies();
    let mut modified = head("HEAD /source/old/a", "\"src\"");
    modified
        .response
        .headers_mut()
        .insert("x-amz-meta-owner", "updated");
    steps.extend([head("HEAD /source/new/a", "\"dst\""), modified]);
    let err = rename(steps).await.unwrap_err();
    assert!(err.to_string().contains("Source changed"), "{err}");
}

#[tokio::test]
async fn conditional_delete_failure_reports_partial_cleanup_without_fallback() {
    let err = rename(through_cleanup(412)).await.unwrap_err();
    let message = err.to_string();
    assert!(
        message.contains("Removed 1") && message.contains("old/b"),
        "{err}"
    );
}

fn move_steps() -> Vec<Step> {
    let mut get = step("GET /source/old/a", 200, "data");
    get.headers = vec![("if-match", "\"src\"")];
    get.response.headers_mut().insert("etag", "\"src\"");
    let mut put = step("PUT /dest/new/a", 200, "");
    put.headers = HEADERS.to_vec();
    put.headers.push(("if-none-match", "*"));
    put.payload = Some(b"data");
    put.response.headers_mut().insert("etag", "\"dst\"");
    vec![
        empty_target("GET /dest/"),
        step("HEAD /dest/new/a", 404, ""),
        head("HEAD /source/old/a", "\"src\""),
        get,
        put,
        head("HEAD /dest/new/a", "\"dst\""),
        head("HEAD /dest/new/a", "\"dst\""),
        head("HEAD /source/old/a", "\"src\""),
        delete("DELETE /source/old/a", "\"src\"", 204),
    ]
}

fn move_item() -> ObjectTransfer {
    ObjectTransfer {
        src_key: "old/a".into(),
        dst_key: "new/a".into(),
        etag: Some("src".into()),
        source_folder: Some("old/".into()),
    }
}

#[tokio::test]
async fn move_preserves_body_and_metadata_and_verifies_destination_receipt() {
    let s3 = script(move_steps());
    let moved = s3
        .client()
        .transfer_objects(
            "source",
            &s3.client(),
            "dest",
            vec![move_item()],
            TransferMode::Move(&super::MoveSummary::default()),
            false,
            |_, _| {},
        )
        .await
        .unwrap();
    assert_eq!(moved, 4);
    s3.assert_finished();
}

#[tokio::test]
async fn move_stops_before_upload_if_get_returns_a_different_version() {
    let mut steps = move_steps();
    steps.truncate(4);
    steps[3].response.headers_mut().insert("etag", "\"other\"");
    let mock = script(steps);
    let client = mock.client();
    let result = client
        .transfer_objects(
            "source",
            &client,
            "dest",
            vec![move_item()],
            TransferMode::Move(&super::MoveSummary::default()),
            false,
            |_, _| {},
        )
        .await;
    assert!(result.unwrap_err().to_string().contains("Source changed"));
    mock.assert_finished();
}

#[tokio::test]
async fn cancelling_at_each_request_stops_all_subsequent_io() {
    for index in 0..move_steps().len() {
        let mut steps = move_steps();
        steps.truncate(index + 1);
        let (notify, paused) = tokio::sync::oneshot::channel();
        steps[index].pause = Some(notify);
        let s3 = script(steps);
        let client = s3.client();
        let stats = Arc::new(super::MoveSummary::default());
        let progress = stats.clone();
        let task = tokio::spawn(async move {
            client
                .transfer_objects(
                    "source",
                    &client,
                    "dest",
                    vec![move_item()],
                    TransferMode::Move(&progress),
                    false,
                    |_, _| {},
                )
                .await
        });
        paused.await.unwrap();
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        let summary = stats.interrupted().unwrap();
        assert!(summary.contains("Removed 0 originals"));
        assert_eq!(
            summary.contains("in flight"),
            index + 1 == move_steps().len()
        );
        s3.assert_finished();
    }
}

fn reviewed(key: &str, tag: &str) -> crate::s3::ReviewedObject {
    crate::s3::ReviewedObject {
        key: key.into(),
        etag: Some(tag.into()),
    }
}

#[tokio::test]
async fn stale_rename_cannot_copy_or_delete_a_new_version() {
    let mock = script(vec![
        step("HEAD /source/new", 404, ""),
        head("HEAD /source/original", "\"updated\""),
    ]);
    let result = mock
        .client()
        .rename_object("source", "original", "new", Some("reviewed".into()))
        .await;
    assert!(result.unwrap_err().to_string().contains("Source changed"));
    mock.assert_finished();
}

#[tokio::test]
async fn missing_identity_aborts_before_any_write() {
    let mock = script(vec![]);
    let client = mock.client();
    let mut objects: Vec<_> = (0..501)
        .map(|i| reviewed(&format!("key-{i}"), "v1"))
        .collect();
    objects[500].etag = Some("*".into());
    assert!(client
        .delete_reviewed("source", &objects, true, |_| {})
        .await
        .is_err());
    assert!(client
        .rename_object("source", "old", "new", None)
        .await
        .is_err());
    mock.assert_finished();
}

#[tokio::test]
async fn conditional_batch_reports_changed_objects_without_retrying() {
    let mut request = step(
        "POST /source/",
        200,
        r#"<DeleteResult>
        <Deleted><Key>old/</Key></Deleted>
        <Error><Key>old/a</Key><Code>PreconditionFailed</Code></Error>
    </DeleteResult>"#,
    );
    request.xml_fragments = vec![
        "<Key>old/</Key><ETag>marker</ETag>",
        "<Key>old/a</Key><ETag>reviewed</ETag>",
    ];
    let mock = script(vec![request]);
    let objects = [reviewed("old/", "marker"), reviewed("old/a", "reviewed")];
    let mut removed = 0;
    let err = mock
        .client()
        .delete_reviewed("source", &objects, true, |n| removed = n)
        .await
        .unwrap_err();
    assert_eq!(removed, 1);
    assert!(err.to_string().contains("old/a (changed since review)"));
    mock.assert_finished();
}

#[tokio::test]
async fn compatible_storage_rechecks_each_version_and_sends_if_match() {
    let mock = script(vec![
        head("HEAD /source/old/a", "\"one\""),
        delete("DELETE /source/old/a", "\"one\"", 204),
        head("HEAD /source/old/b", "\"replacement\""),
    ]);
    let objects = [reviewed("old/a", "one"), reviewed("old/b", "two")];
    let err = mock
        .client()
        .delete_reviewed("source", &objects, false, |_| {})
        .await
        .unwrap_err();
    assert!(err.to_string().contains("old/b changed"));
    mock.assert_finished();
}

#[tokio::test]
async fn incomplete_custom_metadata_blocks_rename_before_writing() {
    let mut source = head("HEAD /source/original", "\"v1\"");
    source
        .response
        .headers_mut()
        .insert("x-amz-missing-meta", "1");
    let mock = script(vec![step("HEAD /source/new", 404, ""), source]);
    let err = mock
        .client()
        .rename_object("source", "original", "new", Some("v1".into()))
        .await
        .unwrap_err();
    assert!(err.to_string().contains("omitted metadata"));
    mock.assert_finished();
}

#[tokio::test]
async fn identical_etag_on_a_new_version_stops_cleanup() {
    let mut steps = verified_copies();
    let mut replacement = head("HEAD /source/old/a", "\"src\"");
    replacement
        .response
        .headers_mut()
        .insert("x-amz-version-id", "replacement");
    steps.extend([head("HEAD /source/new/a", "\"dst\""), replacement]);
    let err = rename(steps).await.unwrap_err();
    assert!(err.to_string().contains("Source changed"));
}

#[tokio::test]
async fn implicit_destination_with_unrelated_contents_prevents_a_folder_merge() {
    let err = rename(vec![
        listing(),
        step(
            "GET /source/",
            200,
            "<ListBucketResult><Contents><Key>new/other</Key></Contents></ListBucketResult>",
        ),
    ])
    .await
    .unwrap_err();
    assert!(err
        .to_string()
        .contains("Destination folder already exists: new/"));
}

#[tokio::test]
async fn implicit_folder_rename_pins_missing_listing_etags_before_preflight() {
    let err = rename(vec![
        step(
            "GET /source/",
            200,
            "<ListBucketResult><Contents><Key>old/a</Key></Contents></ListBucketResult>",
        ),
        head("HEAD /source/old/a", "\"initial\""),
        empty_target("GET /source/"),
        step("HEAD /source/new/a", 404, ""),
        head("HEAD /source/old/a", "\"changed\""),
    ])
    .await
    .unwrap_err();
    assert!(err.to_string().contains("Source changed"));
}

async fn upload(steps: Vec<Step>, size: u64) -> crate::error::Result<(u64, Option<String>)> {
    let file = tempfile::NamedTempFile::new().unwrap();
    file.as_file().set_len(size).unwrap();
    let mock = script(steps);
    let result = mock
        .client()
        .upload_file_with_progress(
            "dest",
            "report",
            file.path().to_str().unwrap(),
            None,
            |_| {},
        )
        .await;
    mock.assert_finished();
    result
}

#[tokio::test]
async fn upload_writes_only_if_the_key_is_still_available() {
    for status in [200, 412] {
        let mut put = step("PUT /dest/report", status, "");
        put.headers.push(("if-none-match", "*"));
        let result = upload(vec![step("HEAD /dest/report", 404, ""), put], 4).await;
        assert_eq!(result.is_ok(), status == 200);
    }
}

#[tokio::test]
async fn multipart_upload_aborts_on_collision_at_completion() {
    let mut part = step("PUT /dest/report", 200, "");
    part.response.headers_mut().insert("etag", "\"part-1\"");
    let mut last = step("PUT /dest/report", 200, "");
    last.response.headers_mut().insert("etag", "\"part-2\"");
    let mut complete = step("POST /dest/report", 412, "");
    complete.headers.push(("if-none-match", "*"));
    let steps = vec![
        step("HEAD /dest/report", 404, ""),
        step("POST /dest/report", 200, "<InitiateMultipartUploadResult><UploadId>id</UploadId></InitiateMultipartUploadResult>"),
        part,
        last,
        complete,
        step("DELETE /dest/report?uploadId=id", 204, ""),
    ];
    assert!(upload(steps, 8 * 1024 * 1024 + 1).await.is_err());
}

#[tokio::test]
async fn upload_rejects_an_existing_key_before_sending_bytes() {
    let result = upload(vec![head("HEAD /dest/report", "\"original\"")], 4).await;
    assert!(result.unwrap_err().to_string().contains("already exists"));
}

#[tokio::test]
async fn upload_does_not_treat_access_denied_as_a_free_key() {
    let result = upload(vec![step("HEAD /dest/report", 403, "")], 4).await;
    assert!(result.is_err());
}

#[tokio::test]
async fn chunked_download_checks_identity_before_using_the_head_length() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("report");
    std::fs::write(&target, b"local").unwrap();
    let download = crate::downloads::Download::start(target.to_str().unwrap(), None).unwrap();
    let mut get = step("GET /source/report", 200, "data");
    get.response.headers_mut().insert("etag", "\"old\"");
    let mock = script(vec![get, head("HEAD /source/report", "\"new\"")]);
    let result = mock
        .client()
        .download_with_progress("source", "report", download, |_, _| {})
        .await;
    assert!(result.unwrap_err().to_string().contains("changed"));
    assert_eq!(std::fs::read(target).unwrap(), b"local");
    mock.assert_finished();
}

#[tokio::test]
async fn partial_response_cannot_replace_a_complete_local_file() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("report");
    std::fs::write(&target, b"local").unwrap();
    let download = crate::downloads::Download::start(target.to_str().unwrap(), None).unwrap();
    let mut get = step("GET /source/report", 206, "part");
    get.response.headers_mut().insert("content-length", "4");
    get.response
        .headers_mut()
        .insert("content-range", "bytes 0-3/256");
    let mock = script(vec![get]);
    let result = mock
        .client()
        .download_with_progress("source", "report", download, |_, _| {})
        .await;
    assert!(result.is_err());
    assert_eq!(std::fs::read(target).unwrap(), b"local");
    mock.assert_finished();
}

#[tokio::test]
async fn metadata_save_rejects_another_edit_with_an_unchanged_etag() {
    let mut latest = head("HEAD /source/report", "\"same\"");
    latest
        .response
        .headers_mut()
        .insert("x-amz-meta-owner", "another");
    let mock = script(vec![head("HEAD /source/report", "\"same\""), latest]);
    let client = mock.client();
    let original = client
        .get_object_metadata("source", "report")
        .await
        .unwrap();
    let mut edited = original.clone();
    edited.cache_control = None;
    let err = client
        .update_object_metadata("source", "report", &original, &edited)
        .await
        .unwrap_err();
    assert!(err.to_string().contains("object changed"));
    mock.assert_finished();
}

#[tokio::test]
async fn metadata_save_preserves_unedited_headers_and_conditions_both_sides_of_copy() {
    const EXPIRES: &str = "Wed, 21 Oct 2015 07:28:00 GMT";
    let original_head = || {
        let mut response = head("HEAD /source/report", "\"original\"");
        let headers = response.response.headers_mut();
        headers.insert("expires", EXPIRES);
        headers.insert("x-amz-website-redirect-location", "/latest");
        headers.insert("x-amz-version-id", "v2");
        response
    };
    let mut save = step(
        "PUT /source/report",
        200,
        r#"<CopyObjectResult><ETag>"next"</ETag></CopyObjectResult>"#,
    );
    save.headers = vec![
        ("x-amz-copy-source", "source/report"),
        ("x-amz-copy-source-if-match", "\"original\""),
        ("if-match", "\"original\""),
        ("x-amz-metadata-directive", "REPLACE"),
        ("x-amz-website-redirect-location", "/latest"),
        ("expires", EXPIRES),
        ("x-amz-meta-owner", "test"),
        ("cache-control", "no-store"),
    ];
    let mock = script(vec![original_head(), original_head(), save]);
    let client = mock.client();
    let original = client
        .get_object_metadata("source", "report")
        .await
        .unwrap();
    // The edit dialog returns the snapshot through JSON.
    let original: crate::s3::ObjectMetadata =
        serde_json::from_value(serde_json::to_value(original).unwrap()).unwrap();
    let mut edited = original.clone();
    edited.cache_control = Some("no-store".into());
    client
        .update_object_metadata("source", "report", &original, &edited)
        .await
        .unwrap();
    mock.assert_finished();
}

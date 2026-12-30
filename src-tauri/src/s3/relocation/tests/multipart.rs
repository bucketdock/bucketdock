use super::*;

const PART: u64 = 8 * 1024 * 1024;
const INITIATED: &str =
    "<InitiateMultipartUploadResult><UploadId>id</UploadId></InitiateMultipartUploadResult>";

#[test]
fn part_sizes_respect_the_part_count_and_size_limits() {
    use crate::s3::upload_part_size;
    let max_part = 5 * 1024_u64.pow(3);
    for (size, expected) in [
        (0, PART),
        (PART * 10_000, PART),
        (PART * 10_000 + 1, PART + 1),
        (max_part * 10_000, max_part),
    ] {
        let part_size = upload_part_size(size).unwrap();
        assert_eq!(part_size, expected);
        assert!(size.div_ceil(part_size) <= 10_000);
    }
    assert!(upload_part_size(max_part * 10_000 + 1).is_err());
    assert!(upload_part_size(u64::MAX).is_err());
}

fn multipart_steps() -> Vec<Step> {
    let mut part = step("PUT /dest/report", 200, "");
    part.response.headers_mut().insert("etag", "\"part-1\"");
    let mut last = step("PUT /dest/report", 200, "");
    last.response.headers_mut().insert("etag", "\"part-2\"");
    let mut complete = step("POST /dest/report", 412, "");
    complete.headers.push(("if-none-match", "*"));
    vec![
        step("HEAD /dest/report", 404, ""),
        step("POST /dest/report", 200, INITIATED),
        part,
        last,
        complete,
        step("DELETE /dest/report?uploadId=id", 204, ""),
    ]
}

#[tokio::test]
async fn multipart_upload_aborts_on_collision_at_completion() {
    assert!(upload(multipart_steps(), PART + 1).await.is_err());
}

#[tokio::test]
async fn cancelling_multipart_aborts_even_if_the_upload_id_arrives_late() {
    use tokio::sync::oneshot;
    for index in [1, 2, 4] {
        let mut steps = multipart_steps();
        let mut abort = steps.pop().unwrap();
        let (notify, paused) = oneshot::channel();
        let (release, resume) = oneshot::channel();
        let (aborted, received) = oneshot::channel();
        steps.truncate(index + 1);
        steps[index].pause = Some(notify);
        steps[index].resume = Some(resume);
        abort.pause = Some(aborted);
        steps.push(abort);
        let mock = script(steps);
        let client = mock.client();
        let file = tempfile::NamedTempFile::new().unwrap();
        file.as_file().set_len(PART + 1).unwrap();
        let task = tokio::spawn(async move {
            client
                .upload_file_with_progress(
                    "dest",
                    "report",
                    file.path().to_str().unwrap(),
                    None,
                    |_| {},
                )
                .await
        });
        paused.await.unwrap();
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        let _ = release.send(());
        tokio::time::timeout(std::time::Duration::from_secs(3), received)
            .await
            .expect("missing multipart abort")
            .unwrap();
        mock.assert_finished();
    }
}

#[tokio::test]
async fn changed_multipart_file_is_aborted_before_the_next_part() {
    let file = tempfile::NamedTempFile::new().unwrap();
    file.as_file().set_len(PART + 1).unwrap();
    let mut steps = multipart_steps();
    steps.drain(3..5); // no second part or completion
    let mock = script(steps);
    let result = mock
        .client()
        .upload_file_with_progress(
            "dest",
            "report",
            file.path().to_str().unwrap(),
            None,
            |loaded| {
                if loaded == PART {
                    file.as_file().set_len(PART + 2).unwrap();
                }
            },
        )
        .await;
    assert!(result.unwrap_err().to_string().contains("File changed"));
    mock.assert_finished();
}

#[tokio::test]
async fn same_size_replacement_before_multipart_completion_is_aborted() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("upload");
    let replacement = dir.path().join("replacement");
    for file in [&path, &replacement] {
        std::fs::File::create(file)
            .unwrap()
            .set_len(PART + 1)
            .unwrap();
    }
    let mut steps = multipart_steps();
    steps.remove(4); // no completion
    let mock = script(steps);
    let result = mock
        .client()
        .upload_file_with_progress("dest", "report", path.to_str().unwrap(), None, |loaded| {
            if loaded == PART + 1 {
                std::fs::rename(&replacement, &path).unwrap();
            }
        })
        .await;
    assert!(result.unwrap_err().to_string().contains("File changed"));
    mock.assert_finished();
}

#[tokio::test]
async fn multipart_copy_streams_distinct_ranges_and_preserves_compressed_asset_headers() {
    let mut source = head("HEAD /source/old/a", "\"src\"");
    let mut target = head("HEAD /dest/new/a", "\"dst\"");
    let mut initiate = step("POST /dest/new/a", 200, INITIATED);
    for (name, value) in [
        ("content-type", "text/css"),
        ("content-encoding", "gzip"),
        ("content-language", "en"),
        ("content-disposition", "inline"),
        ("cache-control", "max-age=300"),
        ("expires", "Wed, 21 Oct 2015 07:28:00 GMT"),
        ("x-amz-website-redirect-location", "/latest"),
        ("x-amz-meta-owner", "test"),
    ] {
        source.response.headers_mut().insert(name, value);
        target.response.headers_mut().insert(name, value);
        initiate.headers.push((name, value));
    }
    source
        .response
        .headers_mut()
        .insert("content-length", "8388612");
    target
        .response
        .headers_mut()
        .insert("content-length", "8388612");
    let mut get = step("GET /source/old/a", 200, "");
    get.response.headers_mut().insert("etag", "\"src\"");
    let mut data = vec![0; PART as usize];
    data.extend_from_slice(b"tail");
    *get.response.body_mut() = SdkBody::from(data);
    let mut first = step("PUT /dest/new/a?partNumber=1", 200, "");
    first.headers.push(("content-length", "8388608"));
    first.response.headers_mut().insert("etag", "\"one\"");
    let mut last = step("PUT /dest/new/a?partNumber=2", 200, "");
    last.payload = Some(b"tail");
    last.response.headers_mut().insert("etag", "\"two\"");
    let mut complete = step(
        "POST /dest/new/a?uploadId=id",
        200,
        r#"<CompleteMultipartUploadResult><ETag>"dst"</ETag></CompleteMultipartUploadResult>"#,
    );
    complete.headers.push(("if-none-match", "*"));
    complete
        .response
        .headers_mut()
        .insert("x-amz-version-id", "multipart");
    target
        .response
        .headers_mut()
        .insert("x-amz-version-id", "multipart");
    let mock = script(vec![
        step("HEAD /dest/new/a", 404, ""),
        source,
        get,
        initiate,
        first,
        last,
        complete,
        target,
    ]);
    let bytes = mock
        .client()
        .transfer_objects(
            "source",
            CopyDestination::ViaDisk(&mock.client()),
            "dest",
            vec![move_item()],
            TransferMode::Copy,
            false,
            |_, _| {},
        )
        .await
        .unwrap();
    assert_eq!(bytes, PART + 4);
    mock.assert_finished();
}

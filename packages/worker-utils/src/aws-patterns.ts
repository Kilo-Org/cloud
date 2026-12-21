// Dependency-free AWS validation patterns shared by Worker schemas, the object store, the
// release rendering script, and the static CloudFormation template.

/** An EC2 AMI ID: `ami-` followed by exactly 8 or 17 lowercase hex characters. */
export const AWS_EC2_IMAGE_ID_PATTERN = 'ami-(?:[a-f0-9]{8}|[a-f0-9]{17})';

/** CloudFormation parameter pattern for an optional AMI override; empty keeps the release image. */
export const AWS_EC2_OPTIONAL_IMAGE_ID_PATTERN = `(${AWS_EC2_IMAGE_ID_PATTERN})?`;

/** An S3 bucket name accepted by the Worker and release manifest. */
export const AWS_S3_BUCKET_NAME_PATTERN = '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$';

export const awsEc2ImageIdRegex = new RegExp(`^${AWS_EC2_IMAGE_ID_PATTERN}$`);
export const awsS3BucketNameRegex = new RegExp(AWS_S3_BUCKET_NAME_PATTERN);

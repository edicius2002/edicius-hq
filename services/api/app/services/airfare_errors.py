class AirfareRemoteError(RuntimeError):
    """A sanitized replica failure."""


class AirfareRemoteUnavailable(AirfareRemoteError):
    """A retryable network, rate-limit, or server failure."""


class AirfareRemoteRejected(AirfareRemoteError):
    """A non-retryable request, schema, or response failure."""


class AirfareHistoryRevisionChanged(AirfareRemoteError):
    """Only the exact history protocol conflict can restart an assembled read."""

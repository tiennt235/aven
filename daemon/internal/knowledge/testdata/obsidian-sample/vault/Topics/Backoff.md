---
title: Exponential backoff
tags: [reliability]
---
# Exponential backoff

Wait base * 2^attempt between retries, up to a cap.

## Jitter

Without jitter, clients that failed together retry together.

# PurrFect Backend

Backend API for the PurrFect Android application.

## Tech Stack

- Node.js
- Express.js
- PostgreSQL
- bcrypt
- Resend
- Multer

## Features

- User registration
- User login
- Cat profile management
- Cat photo upload
- Matching system
- Chat system
- Adoption system
- Notifications
- Forgot Password / OTP password reset

## Forgot Password & OTP

PurrFect includes a password recovery flow:

1. User enters their registered email.
2. Backend generates a secure 6-digit OTP.
3. OTP is stored securely in PostgreSQL.
4. OTP is sent through Resend.
5. User verifies the OTP.
6. User creates a new password.
7. The password is securely updated using bcrypt.

### Development / Testing Email Limitation

During the current development and hackathon testing stage, Resend is being used in its testing configuration. Resend currently restricts test emails to the verified testing email address.

Therefore, OTP email delivery to arbitrary user email addresses is **not enabled in the current development configuration**.

### Production Plan

Before public production launch:

- A custom domain will be configured.
- The domain will be verified with Resend.
- A production sender address such as `no-reply@yourdomain.com` will be configured.
- Forgot Password OTP emails will then be available for actual users.

> The password-reset backend flow is implemented and tested. The remaining production requirement is the email sender/domain configuration.

## Environment Variables

Sensitive credentials such as API keys and database credentials are stored in `.env`.

`.env` is excluded from Git and must never be committed to the repository.
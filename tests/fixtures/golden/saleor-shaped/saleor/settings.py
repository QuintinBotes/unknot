from celery.schedules import crontab

CELERY_BEAT_SCHEDULE = {
    "expire-checkouts": {
        "task": "saleor.checkout.tasks.expire",
        "schedule": crontab(minute=0),
    },
}

# Example input for the rule above.
@app.task
def missing_queue():
    return None

app.conf.beat_schedule = {
    "sample": {"task": "example.missing_queue", "schedule": 60},
}

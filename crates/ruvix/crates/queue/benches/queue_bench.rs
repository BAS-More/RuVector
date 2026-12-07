//! Benchmarks for ruvix-queue operations.
//!
//! Measures performance of queue operations, ring buffers, and zero-copy messaging.
//! Target performance from ADR-087: zero-copy queue operations with minimal overhead.

use criterion::{black_box, criterion_group, criterion_main, BenchmarkId, Criterion, Throughput};
use ruvix_queue::{Duration, KernelQueue, MessageDescriptor, QueueConfig, RingBuffer, RingEntry};
use ruvix_types::{MsgPriority as Priority, RegionHandle};

/// Payload size used by all benchmarks (bytes).
const MSG_SIZE: usize = 64;

/// Fixed payload sent through rings and queues.
const PAYLOAD: [u8; MSG_SIZE] = [0xA5; MSG_SIZE];

/// Create a ring buffer with heap-allocated backing memory.
///
/// The returned `Vec` owns the backing memory and must be kept alive for as
/// long as the ring is used (moving the `Vec` does not move its heap buffer).
fn make_ring(capacity: u32) -> (RingBuffer, Vec<u8>) {
    let len = capacity as usize * (RingEntry::HEADER_SIZE + MSG_SIZE);
    let mut buffer = vec![0u8; len];
    let ring = RingBuffer::new(
        RegionHandle::new(1, 0),
        capacity,
        MSG_SIZE as u32,
        buffer.as_mut_ptr(),
        buffer.len(),
    )
    .expect("failed to create ring buffer");
    (ring, buffer)
}

/// Create a kernel queue with heap-allocated backing memory.
fn make_queue(capacity: u32) -> (KernelQueue, Vec<u8>) {
    KernelQueue::new_heap(QueueConfig::new(capacity, MSG_SIZE as u32))
        .expect("failed to create kernel queue")
}

// ============================================================================
// Ring Buffer Benchmarks
// ============================================================================

fn bench_ring_enqueue(c: &mut Criterion) {
    let mut group = c.benchmark_group("ring_enqueue");

    for capacity in [16u32, 64, 256].iter() {
        group.throughput(Throughput::Elements(1));

        group.bench_with_input(
            BenchmarkId::new("single", capacity),
            capacity,
            |b, &capacity| {
                b.iter_with_setup(
                    || make_ring(capacity),
                    |(mut ring, _buffer)| {
                        let _ = ring.enqueue(black_box(&PAYLOAD), Priority::Normal);
                    },
                );
            },
        );
    }

    // Benchmark enqueue when nearly full
    group.bench_function("near_full", |b| {
        b.iter_with_setup(
            || {
                let (mut ring, buffer) = make_ring(64);
                // Fill to 62/64
                for _ in 0..62 {
                    ring.enqueue(&PAYLOAD, Priority::Normal).unwrap();
                }
                (ring, buffer)
            },
            |(mut ring, _buffer)| {
                let _ = ring.enqueue(black_box(&PAYLOAD), Priority::Normal);
            },
        );
    });

    group.finish();
}

fn bench_ring_dequeue(c: &mut Criterion) {
    let mut group = c.benchmark_group("ring_dequeue");

    group.bench_function("single", |b| {
        b.iter_with_setup(
            || {
                let (mut ring, buffer) = make_ring(64);
                for _ in 0..64 {
                    ring.enqueue(&PAYLOAD, Priority::Normal).unwrap();
                }
                (ring, buffer)
            },
            |(mut ring, _buffer)| {
                let mut out = [0u8; MSG_SIZE];
                let _ = ring.dequeue(&mut out);
            },
        );
    });

    group.bench_function("batch_16", |b| {
        b.iter_with_setup(
            || {
                let (mut ring, buffer) = make_ring(64);
                for _ in 0..64 {
                    ring.enqueue(&PAYLOAD, Priority::Normal).unwrap();
                }
                (ring, buffer)
            },
            |(mut ring, _buffer)| {
                let mut out = [0u8; MSG_SIZE];
                for _ in 0..16 {
                    let _ = black_box(ring.dequeue(&mut out));
                }
            },
        );
    });

    group.finish();
}

fn bench_ring_enqueue_dequeue_cycle(c: &mut Criterion) {
    let mut group = c.benchmark_group("ring_cycle");

    group.bench_function("single_cycle", |b| {
        let (mut ring, _buffer) = make_ring(64);
        let mut out = [0u8; MSG_SIZE];

        b.iter(|| {
            ring.enqueue(black_box(&PAYLOAD), Priority::Normal).unwrap();
            black_box(ring.dequeue(&mut out))
        });
    });

    group.bench_function("burst_8", |b| {
        let (mut ring, _buffer) = make_ring(64);
        let mut out = [0u8; MSG_SIZE];

        b.iter(|| {
            // Burst enqueue
            for _ in 0..8 {
                ring.enqueue(&PAYLOAD, Priority::Normal).unwrap();
            }
            // Burst dequeue
            for _ in 0..8 {
                let _ = black_box(ring.dequeue(&mut out));
            }
        });
    });

    group.finish();
}

// ============================================================================
// Ring Entry Benchmarks
// ============================================================================

fn bench_ring_entry(c: &mut Criterion) {
    let mut group = c.benchmark_group("ring_entry");

    group.bench_function("create", |b| {
        b.iter(|| {
            black_box(RingEntry::new_inline(
                black_box(128),
                black_box(Priority::High),
                black_box(42),
            ))
        });
    });

    group.bench_function("create_descriptor", |b| {
        b.iter(|| {
            black_box(RingEntry::new_descriptor(
                black_box(Priority::Normal),
                black_box(42),
            ))
        });
    });

    group.bench_function("is_descriptor", |b| {
        let entry = RingEntry::new_inline(128, Priority::High, 42);
        b.iter(|| black_box(black_box(&entry).is_descriptor()));
    });

    group.finish();
}

// ============================================================================
// Kernel Queue Benchmarks
// ============================================================================

fn bench_kernel_queue_send(c: &mut Criterion) {
    let mut group = c.benchmark_group("kernel_queue_send");

    for capacity in [16u32, 64, 256].iter() {
        group.throughput(Throughput::Elements(1));

        group.bench_with_input(
            BenchmarkId::new("single", capacity),
            capacity,
            |b, &capacity| {
                b.iter_with_setup(
                    || make_queue(capacity),
                    |(mut queue, _buffer)| {
                        let _ = queue.send(black_box(&PAYLOAD), black_box(Priority::Normal));
                    },
                );
            },
        );
    }

    group.finish();
}

fn bench_kernel_queue_recv(c: &mut Criterion) {
    let mut group = c.benchmark_group("kernel_queue_recv");

    group.bench_function("single", |b| {
        b.iter_with_setup(
            || {
                let (mut queue, buffer) = make_queue(64);
                for _ in 0..64 {
                    queue.send(&PAYLOAD, Priority::Normal).unwrap();
                }
                (queue, buffer)
            },
            |(mut queue, _buffer)| {
                let mut out = [0u8; MSG_SIZE];
                black_box(queue.recv(&mut out))
            },
        );
    });

    group.bench_function("with_timeout", |b| {
        b.iter_with_setup(
            || {
                let (mut queue, buffer) = make_queue(64);
                for _ in 0..64 {
                    queue.send(&PAYLOAD, Priority::Normal).unwrap();
                }
                (queue, buffer)
            },
            |(mut queue, _buffer)| {
                let mut out = [0u8; MSG_SIZE];
                let timeout = Duration::from_micros(1000);
                black_box(queue.recv_timeout(&mut out, timeout))
            },
        );
    });

    group.finish();
}

fn bench_kernel_queue_send_recv_cycle(c: &mut Criterion) {
    let mut group = c.benchmark_group("kernel_queue_cycle");

    group.bench_function("single_cycle", |b| {
        let (mut queue, _buffer) = make_queue(64);
        let mut out = [0u8; MSG_SIZE];

        b.iter(|| {
            queue
                .send(black_box(&PAYLOAD), black_box(Priority::Normal))
                .unwrap();
            black_box(queue.recv(&mut out))
        });
    });

    group.bench_function("high_priority", |b| {
        let (mut queue, _buffer) = make_queue(64);
        let mut out = [0u8; MSG_SIZE];

        b.iter(|| {
            queue
                .send(black_box(&PAYLOAD), black_box(Priority::High))
                .unwrap();
            black_box(queue.recv(&mut out))
        });
    });

    group.bench_function("urgent_priority", |b| {
        let (mut queue, _buffer) = make_queue(64);
        let mut out = [0u8; MSG_SIZE];

        b.iter(|| {
            queue
                .send(black_box(&PAYLOAD), black_box(Priority::Urgent))
                .unwrap();
            black_box(queue.recv(&mut out))
        });
    });

    group.finish();
}

// ============================================================================
// Message Descriptor Benchmarks
// ============================================================================

fn bench_message_descriptor(c: &mut Criterion) {
    let mut group = c.benchmark_group("message_descriptor");

    group.bench_function("create", |b| {
        let region = RegionHandle::new(1, 0);
        b.iter(|| {
            black_box(MessageDescriptor::new(
                black_box(region),
                black_box(0),
                black_box(128),
            ))
        });
    });

    group.bench_function("is_valid", |b| {
        let region = RegionHandle::new(1, 0);
        let desc = MessageDescriptor::new(region, 0, 128);
        b.iter(|| black_box(black_box(&desc).is_valid()));
    });

    group.bench_function("to_from_bytes", |b| {
        let region = RegionHandle::new(1, 0);
        let desc = MessageDescriptor::new(region, 0, 128);
        b.iter(|| {
            let bytes = black_box(&desc).to_bytes();
            black_box(MessageDescriptor::from_bytes(&bytes))
        });
    });

    group.finish();
}

// ============================================================================
// Priority Benchmarks
// ============================================================================

fn bench_priority(c: &mut Criterion) {
    let mut group = c.benchmark_group("priority");

    group.bench_function("comparison", |b| {
        let p1 = Priority::High;
        let p2 = Priority::Normal;
        b.iter(|| black_box(black_box(p1) > black_box(p2)));
    });

    group.bench_function("as_u8", |b| {
        let p = Priority::Urgent;
        b.iter(|| black_box(black_box(p) as u8));
    });

    group.finish();
}

// ============================================================================
// Throughput Benchmarks
// ============================================================================

fn bench_throughput(c: &mut Criterion) {
    let mut group = c.benchmark_group("throughput");

    // Measure raw throughput for ring buffer
    group.throughput(Throughput::Elements(1000));
    group.bench_function("ring_1000_ops", |b| {
        b.iter_with_setup(
            || make_ring(1024),
            |(mut ring, _buffer)| {
                let mut out = [0u8; MSG_SIZE];
                for _ in 0..1000 {
                    ring.enqueue(&PAYLOAD, Priority::Normal).unwrap();
                }
                for _ in 0..1000 {
                    let _ = black_box(ring.dequeue(&mut out));
                }
            },
        );
    });

    // Kernel queue throughput
    group.bench_function("kernel_queue_1000_ops", |b| {
        b.iter_with_setup(
            || make_queue(1024),
            |(mut queue, _buffer)| {
                let mut out = [0u8; MSG_SIZE];
                for _ in 0..1000 {
                    queue.send(&PAYLOAD, Priority::Normal).unwrap();
                }
                for _ in 0..1000 {
                    let _ = black_box(queue.recv(&mut out));
                }
            },
        );
    });

    group.finish();
}

// ============================================================================
// Latency Benchmarks (for ADR-087 targets)
// ============================================================================

fn bench_latency(c: &mut Criterion) {
    let mut group = c.benchmark_group("latency");
    group.sample_size(1000);

    // Target: queue operations should be minimal overhead
    group.bench_function("ring_enqueue_latency", |b| {
        let (mut ring, _buffer) = make_ring(64);
        let mut out = [0u8; MSG_SIZE];

        b.iter(|| {
            if ring.is_full() {
                let _ = ring.dequeue(&mut out);
            }
            ring.enqueue(black_box(&PAYLOAD), Priority::Normal).unwrap();
        });
    });

    group.bench_function("ring_dequeue_latency", |b| {
        let (mut ring, _buffer) = make_ring(64);
        let mut out = [0u8; MSG_SIZE];
        // Keep buffer half-full
        for _ in 0..32 {
            ring.enqueue(&PAYLOAD, Priority::Normal).unwrap();
        }

        b.iter(|| {
            if ring.is_empty() {
                for _ in 0..32 {
                    ring.enqueue(&PAYLOAD, Priority::Normal).unwrap();
                }
            }
            black_box(ring.dequeue(&mut out))
        });
    });

    group.bench_function("kernel_queue_send_latency", |b| {
        let (mut queue, _buffer) = make_queue(64);
        let mut out = [0u8; MSG_SIZE];

        b.iter(|| {
            if queue.len() >= 60 {
                for _ in 0..30 {
                    let _ = queue.recv(&mut out);
                }
            }
            queue
                .send(black_box(&PAYLOAD), black_box(Priority::Normal))
                .unwrap();
        });
    });

    group.bench_function("descriptor_create_latency", |b| {
        let region = RegionHandle::new(1, 0);
        b.iter(|| {
            black_box(MessageDescriptor::new(
                black_box(region),
                black_box(0),
                black_box(128),
            ))
        });
    });

    group.finish();
}

// ============================================================================
// Memory Pattern Benchmarks
// ============================================================================

fn bench_memory_patterns(c: &mut Criterion) {
    let mut group = c.benchmark_group("memory_patterns");

    // Sequential access pattern
    group.bench_function("sequential_enqueue_dequeue", |b| {
        b.iter_with_setup(
            || make_ring(256),
            |(mut ring, _buffer)| {
                let mut out = [0u8; MSG_SIZE];
                // Sequential enqueue
                for _ in 0..256 {
                    ring.enqueue(&PAYLOAD, Priority::Normal).unwrap();
                }
                // Sequential dequeue
                for _ in 0..256 {
                    let _ = black_box(ring.dequeue(&mut out));
                }
            },
        );
    });

    // Interleaved pattern (more realistic)
    group.bench_function("interleaved_ops", |b| {
        b.iter_with_setup(
            || make_ring(256),
            |(mut ring, _buffer)| {
                let mut out = [0u8; MSG_SIZE];
                for _ in 0..256 {
                    // Enqueue 2, dequeue 1
                    let _ = ring.enqueue(&PAYLOAD, Priority::Normal);
                    let _ = ring.enqueue(&PAYLOAD, Priority::Normal);
                    let _ = black_box(ring.dequeue(&mut out));
                }
            },
        );
    });

    // Priority mixing
    group.bench_function("mixed_priority", |b| {
        let priorities = [
            Priority::Low,
            Priority::Normal,
            Priority::High,
            Priority::Urgent,
        ];

        b.iter_with_setup(
            || make_queue(256),
            |(mut queue, _buffer)| {
                let mut out = [0u8; MSG_SIZE];
                for i in 0..256 {
                    let priority = priorities[i % 4];
                    queue.send(&PAYLOAD, priority).unwrap();
                }
                for _ in 0..256 {
                    let _ = black_box(queue.recv(&mut out));
                }
            },
        );
    });

    group.finish();
}

// ============================================================================
// Duration Benchmarks
// ============================================================================

fn bench_duration(c: &mut Criterion) {
    let mut group = c.benchmark_group("duration");

    group.bench_function("from_nanos", |b| {
        b.iter(|| black_box(Duration::from_nanos(black_box(1_000_000))));
    });

    group.bench_function("from_micros", |b| {
        b.iter(|| black_box(Duration::from_micros(black_box(1_000))));
    });

    group.bench_function("from_millis", |b| {
        b.iter(|| black_box(Duration::from_millis(black_box(100))));
    });

    group.bench_function("as_nanos", |b| {
        let duration = Duration::from_millis(100);
        b.iter(|| black_box(black_box(duration).as_nanos()));
    });

    group.bench_function("comparison", |b| {
        let d1 = Duration::from_millis(100);
        let d2 = Duration::from_millis(200);
        b.iter(|| black_box(black_box(d1) < black_box(d2)));
    });

    group.finish();
}

criterion_group!(
    benches,
    bench_ring_enqueue,
    bench_ring_dequeue,
    bench_ring_enqueue_dequeue_cycle,
    bench_ring_entry,
    bench_kernel_queue_send,
    bench_kernel_queue_recv,
    bench_kernel_queue_send_recv_cycle,
    bench_message_descriptor,
    bench_priority,
    bench_throughput,
    bench_latency,
    bench_memory_patterns,
    bench_duration,
);

criterion_main!(benches);

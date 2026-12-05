-- Runs once when the MySQL volume is first created.
-- A separate database for the integration tests, so they never touch demo data.
CREATE DATABASE IF NOT EXISTS heron_test CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
GRANT ALL PRIVILEGES ON heron_test.* TO 'heron'@'%';
FLUSH PRIVILEGES;

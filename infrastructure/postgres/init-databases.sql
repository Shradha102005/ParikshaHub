-- Initialize isolated databases for each ParikshaHub microservice.
-- Each service owns its own database and must not directly query another service's database.

CREATE DATABASE application_db;
CREATE DATABASE examination_db;
CREATE DATABASE evaluation_db;
